// An approval that waits: who may answer it, and what ends it without an answer. The host is a real one with the mock agent.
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
  const { harness, project } = host.server.openProject(host.root);
  const connect = async (transport: "ipc" | "ws" = "ws") => {
    const { client } = await HostClient.connect({ hostDir: host.server.hostDir, transport });
    t.after(() => client.close());
    const call = (method: string, params: object = {}) =>
      client.request<RpcResult>(method, { ...params }, { projectId: host.projectId });
    return { client, call };
  };
  const { call } = await connect("ipc");
  await call("harness.profile.register", {
    profile: { id: AGENT, name: "Mock", executable: process.execPath, arguments: [MOCK_ACP_SCRIPT], envRefs: [] },
  });
  await call("host.config.update", { patch: { maxPermissionCeiling: "auto" } });
  const [{ threadId }] = (await call("thread.list")).threads;
  const nextEvent = (type: NormalizedTurnEvent["type"]) =>
    new Promise<any>(resolve => {
      const off = harness.onEvent(ev => {
        if (ev.type !== type) return;
        off();
        resolve(ev);
      });
    });
  /** A client starts a session, or goes on with one, and a turn in it that asks for a permission. */
  const ask = async (from: Client, given: { sessionId?: string; permissionMode?: string } = {}) => {
    const sessionId =
      given.sessionId ??
      (await from.call("harness.session.start", { profileId: AGENT, allowUnverifiedAuth: true, ...given })).sessionId;
    const asked = nextEvent("approval.requested");
    const turnEnds = nextEvent("turn.completed");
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
  return { ...host, harness, project, connect, call, threadId, ask, waiting, answers };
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
  const { decision } = reopened.approvals.get(last.approvalId)!;
  reopened.close();
  assert.equal(decision, "revoked");
});
