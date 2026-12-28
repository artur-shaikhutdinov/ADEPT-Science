// @story US-120
// An approval that waits: who may answer it, what ends it without an answer, and that it goes on waiting while its window
// is loaded again, has lost the connection or is closed. The host is a real one with the mock agent.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { HostClient } from "../apps/server/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";
import type { NormalizedTurnEvent, ServiceError } from "../packages/contracts/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { InMemoryKeychainBackend } from "../packages/harness/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { rpcHost } from "./rpc-fixture.ts";

const AGENT = "acp:mock";

type Client = { client: HostClient; call: (method: string, params?: object) => Promise<RpcResult> };

async function approvalHost(t: TestContext) {
  const host = await rpcHost(t, () => {}, {}, { keychain: new InMemoryKeychainBackend() });
  const { harness } = host.server.openProject(host.root);
  const connect = async (transport: "ipc" | "ws" = "ws") => {
    const { client } = await HostClient.connect({ hostDir: host.server.hostDir, transport });
    t.after(() => client.close());
    const call = (method: string, params: object = {}) =>
      client.requestByName<RpcResult>(method, { ...params }, { projectId: host.projectId });
    return { client, call };
  };
  const { call } = await connect("ipc");
  await call("harness.profile.register", {
    profile: { id: AGENT, name: "Mock", executable: process.execPath, arguments: [MOCK_ACP_SCRIPT], envRefs: [] },
  });
  await call("host.config.update", { patch: { maxPermissionCeiling: "auto" } });
  const [{ threadId }] = (await call("thread.list")).threads;
  const nextEvent = (type: NormalizedTurnEvent["type"], sessionId: string) =>
    new Promise<any>(resolve => {
      const off = harness.onEvent(ev => {
        if (ev.type !== type || ev.sessionId !== sessionId) return;
        off();
        resolve(ev);
      });
    });
  /** A client starts a session, or goes on with one, and a turn in it that asks for a permission. */
  const ask = async (from: Client, given: { sessionId?: string; permissionMode?: string } = {}) => {
    const sessionId =
      given.sessionId ??
      (await from.call("harness.session.start", { profileId: AGENT, allowUnverifiedAuth: true, ...given })).sessionId;
    const asked = nextEvent("approval.requested", sessionId);
    const turnEnds = nextEvent("turn.completed", sessionId);
    const turn = { sessionId, threadId, prompt: "[APPROVAL] write", awaitCompletion: false };
    const { turnId } = await from.call("harness.turn.send", turn);
    const { approvalId } = await asked;
    /** What the agent said after it got its answer. */
    const agentSaid = async (): Promise<string> => (await turnEnds).text;
    return { sessionId, turnId, approvalId, agentSaid };
  };
  const waiting = async (from: Client): Promise<string[]> =>
    (await from.call("host.inbox.list")).items.map((item: any) => item.payload.approvalId);
  /** The answers in the journal, as [approval, decision, reason]. */
  const answers = () =>
    host
      .journal()
      .filter(ev => ev.type === "ApprovalResolved")
      .map(({ data }) => [data.approvalId, data.decision, data.reason]);
  return { ...host, harness, connect, call, threadId, nextEvent, ask, waiting, answers };
}
const refusal = (request: Promise<unknown>) =>
  request.then(
    () => assert.fail("must be refused"),
    (err: ServiceError) => err.failure.code,
  );

test("every client that has the token of the host may answer, whoever asked the agent, and nobody else", async t => {
  const { ask, connect, answers, server } = await approvalHost(t);
  const owner = await connect();
  for (const transport of ["ipc", "ws"] as const) {
    const { approvalId, agentSaid } = await ask(owner);
    const other = await connect(transport);
    assert.equal((await other.call("harness.approval.decide", { approvalId, decision: "allow-once" })).seq > 0, true);
    assert.equal(await agentSaid(), "APPROVED:allow_once");
    assert.deepEqual(answers().at(-1), [approvalId, "allow-once", undefined]);
  }

  const { approvalId } = await ask(owner);
  const before = answers().length;
  const stranger = new WebSocket(server.wsUrl);
  const closed = new Promise<number>(resolve => stranger.addEventListener("close", ev => resolve(ev.code)));
  await new Promise(resolve => stranger.addEventListener("open", resolve));
  const params = { approvalId, decision: "allow-once" };
  stranger.send(JSON.stringify({ kind: "req", id: "1", method: "harness.approval.decide", params }));
  assert.equal(await closed, 1008);
  assert.equal(answers().length, before);
});

test("a waiting approval ends as revoked with Stop, a lower permission mode, its session, and the host", async t => {
  const { ask, connect, call, harness, server, answers, root, projectId } = await approvalHost(t);
  const owner = await connect();
  const stopped = await ask(owner);
  await (await connect()).call("harness.turn.cancel", { sessionId: stopped.sessionId });
  assert.deepEqual(answers().at(-1), [stopped.approvalId, "revoked", "Turn cancelled by user"]);
  assert.equal(
    await refusal(call("harness.approval.decide", { approvalId: stopped.approvalId, decision: "deny" })),
    "APPROVAL_REVOKED",
  );

  const lowered = await ask(owner, { permissionMode: "auto" });
  await call("host.config.update", { patch: { maxPermissionCeiling: "supervised" } });
  assert.deepEqual(answers().at(-1), [lowered.approvalId, "revoked", "Permission ceiling lowered to supervised"]);
  assert.equal(await lowered.agentSaid(), "DENIED_BY_CLIENT");

  const closed = await ask(owner);
  await harness.closeSession(closed.sessionId);
  assert.deepEqual(answers().at(-1), [closed.approvalId, "revoked", "Session closed"]);

  const last = await ask(owner);
  assert.equal(await refusal(call("host.projects.close", { projectId })), "ATTEMPT_ACTIVE");
  assert.equal(await refusal(call("host.shutdown")), "ATTEMPT_ACTIVE");
  await server.close();
  const reopened = new Project(root);
  const { decision, reason } = reopened.approvals.get(last.approvalId)!;
  reopened.close();
  assert.deepEqual([decision, reason], ["revoked", "Project closing"]);
});

test("an approval waits while its window is loaded again, and the window that comes back or another one answers it", async t => {
  const { ask, connect, answers, waiting, journal, threadId, harness } = await approvalHost(t);
  for (const transport of ["ws", "ipc"] as const) {
    const window = await connect(transport);
    const { sessionId, turnId, approvalId, agentSaid } = await ask(window);
    const before = journal().length;
    window.client.close();
    const [reloaded, other] = [await connect(), await connect()];
    assert.equal(harness.releaseLease(sessionId, "nobody").remainingLeases, 0, "the host has seen that it is gone");
    for (const client of [reloaded, other]) {
      assert.deepEqual(await waiting(client), [approvalId], "in Needs You");
      const chat = (await client.call("harness.approval.list", { threadId })).approvals.at(-1);
      assert.deepEqual([chat.approvalId, chat.turnId, chat.decision], [approvalId, turnId, undefined], "in the chat");
    }
    assert.equal(journal().length, before, "nothing is written because a window goes or comes");

    const decide = (from: Client, decision: string) => from.call("harness.approval.decide", { approvalId, decision });
    // Both windows answer at the same time: the first one counts, and the other one is told.
    const [first, second] = await Promise.allSettled([decide(reloaded, "allow-once"), decide(other, "deny")]);
    assert.deepEqual([first.status, second.status].sort(), ["fulfilled", "rejected"]);
    const [allowed, refused] = first.status === "fulfilled" ? [true, second] : [false, first];
    assert.equal((refused as PromiseRejectedResult).reason.failure.code, "REVIEW_CONFLICT");
    assert.equal(await agentSaid(), allowed ? "APPROVED:allow_once" : "DENIED_BY_CLIENT");
    assert.deepEqual(answers().slice(-1), [[approvalId, allowed ? "allow-once" : "deny", undefined]]);
    assert.deepEqual(await waiting(other), []);
  }
  assert.equal(answers().length, 2);
});

test("without any window the request waits and nothing is allowed, and a later window can stop the turn", async t => {
  const { ask, connect, answers, call, nextEvent } = await approvalHost(t);
  const window = await connect();
  const { approvalId, agentSaid, sessionId } = await ask(window);
  window.client.close();
  let said = false;
  void agentSaid().then(() => (said = true));
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(said, false);
  assert.deepEqual(answers(), []);

  const back = await connect();
  const ended = nextEvent("turn.completed", sessionId);
  await back.call("harness.turn.cancel", { sessionId });
  assert.equal((await ended).outcome, "cancelled");
  assert.deepEqual(answers().at(-1), [approvalId, "revoked", "Turn cancelled by user"]);
  assert.deepEqual((await call("host.inbox.list")).items, []);
});

test("an answer that is on its way when the connection breaks counts once", async t => {
  const { ask, connect, answers, waiting } = await approvalHost(t);
  const window = await connect();
  const { approvalId, agentSaid } = await ask(window);
  const sent = window.call("harness.approval.decide", { approvalId, decision: "allow-session" });
  window.client.close();
  await assert.rejects(sent);
  const back = await connect();
  // Whether it arrived is for the host to say. If not, the user answers again.
  if ((await waiting(back)).length) {
    await back.call("harness.approval.decide", { approvalId, decision: "allow-session" });
  } else {
    const again = back.call("harness.approval.decide", { approvalId, decision: "deny" });
    assert.equal(await refusal(again), "REVIEW_CONFLICT");
  }
  assert.equal(await agentSaid(), "APPROVED:allow_once");
  assert.deepEqual(answers(), [[approvalId, "allow-session", undefined]]);
});

test("a turn that ends while its approval waits takes it along: nobody could answer it any more", async t => {
  const { ask, connect, answers, waiting, harness, journal } = await approvalHost(t);
  const window = await connect();
  const other = await ask(window);
  const { approvalId, turnId, sessionId, agentSaid } = await ask(window);
  // The process of the agent ends by itself.
  const transport = harness["sessions"].get(sessionId)!.transport as unknown as { child: { kill(): void } };
  transport.child.kill();
  await agentSaid();
  await harness.closeSession(sessionId);
  assert.deepEqual(answers(), [[approvalId, "revoked", "Turn ended"]]);
  const ends = journal().filter(ev => ev.data.turnId === turnId && /Resolved|Completed/.test(ev.type));
  assert.deepEqual(
    ends.map(ev => ev.type),
    ["ApprovalResolved", "TurnCompleted"],
  );
  assert.deepEqual(await waiting(window), [other.approvalId], "the one of another turn goes on waiting");
});
