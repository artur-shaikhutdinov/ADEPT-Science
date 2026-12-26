// A chat while its turn runs: what is saved and when, so that a window can be closed, loaded again or away in the
// meantime. The host is a real one with the mock agent; the window is the code of `apps/web` that decides what it sends.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { savedChange } from "../apps/web/src/lib/runningTurn.ts";
import type { ThreadMessageItem } from "../packages/contracts/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { InMemoryKeychainBackend } from "../packages/harness/src/index.ts";
import { rpcHost, seedTurn } from "./rpc-fixture.ts";

const AGENT = "acp:mock";

async function chatHost(t: TestContext) {
  const host = await rpcHost(t, seedTurn, {}, { keychain: new InMemoryKeychainBackend() });
  const runtime = host.server.openProject(host.root);
  const call = (method: string, params: object = {}) => host.send(method, params, { projectId: host.projectId });
  const [{ threadId }] = (await call("thread.list")).threads;
  const messages = async (): Promise<ThreadMessageItem[]> => (await call("thread.history", { threadId })).items;
  /** A window that shows the chat as it is saved now. */
  const openWindow = async () => {
    let shown = await messages();
    return {
      shown: () => shown,
      /** Changes what is shown, and saves it as the window does. */
      change: async (next: (prev: ThreadMessageItem[]) => ThreadMessageItem[]) => {
        const change = savedChange(shown, (shown = next(shown)));
        if (change) await call("thread.update", { threadId, ...change });
      },
    };
  };
  const startSession = async (): Promise<string> => {
    const profile = {
      id: AGENT,
      name: "Mock",
      executable: process.execPath,
      arguments: [MOCK_ACP_SCRIPT],
      envRefs: [],
    };
    await call("harness.profile.register", { profile });
    return (await call("harness.session.start", { profileId: AGENT, allowUnverifiedAuth: true })).sessionId;
  };
  return { ...host, ...runtime, call, threadId, messages, openWindow, startSession };
}

const message = (turnId: string, body = "Derive"): ThreadMessageItem => ({
  id: `user-${turnId}`,
  kind: "user",
  title: "RESEARCH",
  body,
  turnId,
});
const card = (turnId: string, more: Partial<ThreadMessageItem> = {}): ThreadMessageItem => ({
  id: `turn-${turnId}`,
  kind: "assistant",
  title: "Mock",
  body: "",
  status: "thinking",
  turnId,
  ...more,
});
const check = (id: string): ThreadMessageItem => ({ id, kind: "cas", title: id, body: "T = 2π", passed: true });
const add =
  (...items: ThreadMessageItem[]) =>
  (prev: ThreadMessageItem[]) => [...prev, ...items];
const replace = (item: ThreadMessageItem) => (prev: ThreadMessageItem[]) =>
  prev.map(it => (it.id === item.id ? item : it));
const ids = (items: ThreadMessageItem[]) => items.map(it => it.id);

test("the message of the user is saved when the turn starts, and the answer only when it ends", async t => {
  const { messages, openWindow } = await chatHost(t);
  const window = await openWindow();
  await window.change(add(message("t"), card("t")));
  assert.deepEqual(await messages(), [message("t")]);
  // The user runs the checks meanwhile: the answer so far is not saved with them.
  await window.change(replace(card("t", { status: "streaming", body: "T =" })));
  await window.change(add(check("cas")));
  assert.deepEqual(ids(await messages()), ["user-t", "cas"]);
  await window.change(replace(card("t", { status: "done", body: "T = 2" })));
  assert.deepEqual(await messages(), window.shown());
  assert.deepEqual(ids(await messages()), ["user-t", "turn-t", "cas"], "where the window shows it");
  assert.equal(savedChange(window.shown(), [...window.shown()]), null, "nothing to save");
});

test("a window with an older list replaces nothing that is newer, whenever it saves", async t => {
  const { call, messages, openWindow, threadId } = await chatHost(t);
  const plan = (status: string) => ({ ...check("plan"), body: status });
  for (let position = 0; position <= 4; position++) {
    await call("thread.update", { threadId, items: [check("first"), plan("pending")] });
    const [window, other] = [await openWindow(), await openWindow()];
    const writes = [
      () => window.change(add(message("t"), card("t"))),
      () => window.change(replace(plan("completed"))),
      () => window.change(add(check("cas"))),
      () => window.change(replace(card("t", { status: "done", body: "T = 2" }))),
    ];
    // It has loaded the chat before all of this.
    writes.splice(position, 0, () => other.change(add(check("other"))));
    for (const write of writes) await write();
    const saved = await messages();
    assert.deepEqual(
      saved.filter(it => it.id !== "other"),
      window.shown(),
      `the other window saves at ${position}`,
    );
    assert.equal(saved.length, window.shown().length + 1);
  }
});

test("a chat that the window shows no more, since it was archived during the turn, keeps its messages", async t => {
  const { call, messages, threadId } = await chatHost(t);
  await call("thread.update", { threadId, items: [check("first"), message("t")] });
  await call("thread.archive", { threadId });
  const change = savedChange([], [card("t", { status: "done" })]);
  await call("thread.update", { threadId, ...change });
  assert.deepEqual(ids(await messages()), ["first", "user-t", "turn-t"]);
});

test("without the list of changes, `items` replaces all messages, as older clients expect", async t => {
  const { call, messages, threadId } = await chatHost(t);
  await call("thread.update", { threadId, items: [check("a"), check("b")] });
  await call("thread.update", { threadId, items: [check("b")] });
  assert.deepEqual(ids(await messages()), ["b"]);
});

test("the host saves the answer of a turn whose window is gone, after the journal has the end of the turn", async t => {
  const { call, harness, messages, openWindow, project, startSession, threadId, threads } = await chatHost(t);
  const sessionId = await startSession();
  const outcomes: unknown[] = [];
  const { saveAnswer } = threads;
  t.mock.method(threads, "saveAnswer", (turn: Parameters<typeof saveAnswer>[0]) => {
    outcomes.push(project.turns.get(turn.result.turnId)?.outcome);
    saveAnswer.call(threads, turn);
  });
  const send = (turnId: string, prompt: string, more: object = {}) =>
    call("harness.turn.send", { sessionId, turnId, threadId, prompt, mode: "research", ...more });
  const window = await openWindow();
  await window.change(add(message("whole"), card("whole")));
  await send("whole", "Derive");
  const [, answer] = await messages();
  assert.deepEqual(
    [answer.id, answer.kind, answer.title, answer.body, answer.status, answer.turnId, answer.retryContext],
    [
      "turn-whole",
      "assistant",
      "Mock",
      "ADEPT_CONFORMANCE_OK",
      "done",
      "whole",
      { prompt: "Derive", mode: "research" },
    ],
  );

  await window.change(add(message("plan"), card("plan")));
  const { proposedPlan } = await send("plan", "Change k", { mode: "plan" });
  const planCard = (await messages()).at(-1)!;
  assert.deepEqual([planCard.id, planCard.kind, planCard.plan], [`plan-${proposedPlan.planId}`, "plan", proposedPlan]);
  // The window that still waits saves its own card for the same turn: it replaces this one.
  const own = { ...planCard, title: "With what only the window knows" };
  await window.change(prev => prev.map(it => (it.id === "turn-plan" ? own : it)));
  assert.deepEqual((await messages()).at(-1), own);
  assert.equal((await messages()).length, 4);

  await window.change(add(message("stopped"), card("stopped")));
  const stopped = send("stopped", "[SLOW]");
  await call("harness.turn.cancel", { sessionId, turnId: "stopped" });
  await stopped;
  assert.equal((await messages()).at(-1)!.status, "cancelled");

  await window.change(add(message("stubborn"), card("stubborn")));
  send("stubborn", "[STUBBORN_SLOW]").catch(() => {});
  await call("harness.turn.cancel", { sessionId, turnId: "stubborn", timeoutMs: 50 });
  const { status, errorMessage } = (await messages()).at(-1)!;
  assert.deepEqual([status, errorMessage], ["error", "Transport did not confirm turn stop within timeout"]);
  assert.deepEqual(outcomes, ["completed", "completed", "cancelled", "stop_unconfirmed"]);
  await harness.closeSession(sessionId);
  assert.equal((await messages()).length, 8, "one answer for each turn, also for the one that ended later");
});

test("a turn whose message is not in the chat, as of an older window or another client, saves nothing there", async t => {
  const { call, messages, startSession, threadId } = await chatHost(t);
  const sessionId = await startSession();
  await call("thread.update", { threadId, items: [{ id: "user-1", kind: "user", title: "", body: "Derive" }] });
  for (const more of [{ threadId }, {}, { threadId: "unknown" }]) {
    await call("harness.turn.send", { sessionId, prompt: "Derive", ...more });
  }
  assert.deepEqual(ids(await messages()), ["user-1"]);
});
