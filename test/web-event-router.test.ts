import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createEventRouter } from "../apps/web/src/lib/eventRouter.ts";
import { ThreadSessionRegistry, type ActiveTurnRecord } from "../apps/web/src/lib/sessionRegistry.ts";
import { ClientRpcError } from "../apps/web/src/transport/client.ts";
import type { ResearchThread, RpcEvtFrame } from "../packages/contracts/src/index.ts";

// Where the window takes what the host sends without being asked (R4, #64). No React and no Electron: the targets record
// their calls, and the answers of the host come when the test says so.

function windowOf(open: string | null) {
  const calls: unknown[][] = [];
  const saved: {
    projectId: string;
    threadId: string;
    answer: (items?: unknown[]) => void;
    fail: (error: Error) => void;
  }[] = [];
  const registry = new ThreadSessionRegistry();
  const note =
    (name: string) =>
    (...args: unknown[]) =>
      void calls.push([name, ...args]);
  const window = {
    calls,
    open,
    /** The project of each stream. */
    streams: { stream: "A" } as Record<string, string>,
    registry,
    saved,
    /** The calls since the last time. */
    news: () => calls.splice(0),
  };
  const route = createEventRouter({
    activeProject: () => window.open,
    projectOfStream: streamId => window.streams[streamId],
    registry,
    inbox: note("inbox"),
    settings: note("settings"),
    projectChanged: note("projectChanged"),
    approvalsChanged: note("approvalsChanged"),
    savedChat: (projectId, threadId) => {
      const { promise, resolve, reject } = Promise.withResolvers<ResearchThread>();
      const answer = (items: unknown[] = []) => resolve({ threadId, items } as ResearchThread);
      saved.push({ projectId, threadId, answer, fail: reject });
      return promise;
    },
    settleTurns: (projectId, [chat]) =>
      calls.push(["settleTurns", projectId, chat.threadId, registry.getActiveTurn(projectId, chat.threadId)?.ended]),
    showText: turn => calls.push(["showText", turn.projectId, turn.threadId, turn.live.text]),
    showTurns: note("showTurns"),
    queue: note("queue"),
    chatsSaving: note("chatsSaving"),
    wire: note("wire"),
    terminal: note("terminal"),
  });
  const send = (topic: string, payload: unknown, more: Partial<RpcEvtFrame> = {}) =>
    route({ kind: "evt", streamId: "stream", topic, payload, ...more });
  return Object.assign(window, { send });
}

const offline = new ClientRpcError({ version: 1, code: "TRANSPORT_ERROR", message: "Reconnecting" });
const settled = () => new Promise(resolve => setImmediate(resolve));
const completed = (projectId: string, turnId: string) => ({
  type: "TurnCompleted",
  projectId,
  seq: 8,
  data: { sessionId: "s", turnId },
});
const started = (turnId: string, threadId?: string) => ({
  type: "turn.started",
  sessionId: "s",
  turnId,
  ...(threadId ? { threadId, profileId: "acp:mock", startedAt: 1 } : {}),
});
const turn = (projectId: string, turnId: string, awaited: boolean): ActiveTurnRecord => ({
  projectId,
  threadId: "chat",
  turnId,
  awaited,
  sessionId: "s",
  cardId: `turn-${turnId}`,
  startedAt: 1,
  profileId: "acp:mock",
  live: { textStart: 0, text: "" },
});

test("the inbox, the settings, wire records and terminal text each go to their own place", () => {
  const w = windowOf("A");
  const inbox = { revision: 1, items: [] };
  const config = { meta: { revision: 2 } };
  const record = { seq: 1, sessionId: "s" };
  const text = { terminalId: "t", projectId: "A", data: "x" };
  w.send("host.inbox", inbox);
  w.send("host.config.changed", config);
  w.send("harness.wire", record);
  w.send("chats.saving", { notSaved: "full" });
  w.send("chats.saving", { notSaved: "full" }, { streamId: "ended" });
  w.send("terminal.data", text);
  assert.deepEqual(w.news(), [
    ["inbox", inbox],
    ["settings", config],
    ["wire", "A", record],
    ["chatsSaving", "A", { notSaved: "full" }],
    ["terminal", text],
  ]);
  w.send("host.sample.progress", { stage: "run" });
  w.send("host.inbox", null);
  assert.deepEqual(w.news(), [], "a topic for others, and a frame without content");
});

test("only the journal of the open project makes the window read it again", () => {
  const w = windowOf("A");
  w.send("journal.event", { type: "Accepted", projectId: "A", seq: 5 }, { seq: 6 });
  w.send("journal.event", { type: "Accepted", projectId: "A", seq: 7 });
  w.send("journal.event", { type: "Accepted", projectId: "B", seq: 9 }, { seq: 9 });
  assert.deepEqual(w.news(), [
    ["projectChanged", "A", 6],
    ["projectChanged", "A", 7],
  ]);
  w.open = null;
  w.send("journal.event", { type: "Accepted", projectId: "A", seq: 8 });
  assert.deepEqual(w.news(), []);
});

test("the approvals are read again for each event that may change them (#206)", () => {
  const w = windowOf("A");
  const read = (type: string) => {
    w.send("journal.event", { type, projectId: "A", seq: 1, data: {} });
    return w.news().some(([name]) => name === "approvalsChanged");
  };
  const domain = (file: string) => fs.readFileSync(new URL(`../packages/domain/src/${file}`, import.meta.url), "utf8");
  const known = [...domain("validate-event.ts").matchAll(/case "(\w+)"/g)].map(([, type]) => type);
  assert.ok(known.length > 30);
  const about = known.filter(read);
  for (const type of ["ApprovalRequested", "ApprovalResolved", "TurnCompleted", "SessionPermissionLowered", "NewOne"])
    assert.ok(read(type), type);
  assert.ok(
    about.every(type => /^(Approval|Session|Turn|Plan)/.test(type)),
    about.join(),
  );

  // The part of the reducer for each event: those that touch the approvals are among the ones above.
  const parts = domain("apply-event.ts").split(/(?=if \(e\.type === )/);
  const touching = parts.filter(p => p.includes("state.approvals")).map(p => /^if \(e\.type === "(\w+)"/.exec(p)?.[1]);
  assert.deepEqual(touching, ["ApprovalRequested", "ApprovalResolved"]);
});

test("the end of a turn brings its saved chat, unless this window waits for the answer itself", async () => {
  const w = windowOf("A");
  w.registry.setActiveTurn(turn("A", "t", true));
  w.send("journal.event", completed("A", "t"));
  w.send("journal.event", completed("A", "unknown"));
  assert.equal(w.saved.length, 0);

  w.registry.getActiveTurn("A", "chat")!.awaited = false;
  w.send("journal.event", completed("A", "t"));
  assert.deepEqual([w.saved[0].projectId, w.saved[0].threadId], ["A", "chat"]);
  assert.equal(w.registry.getActiveTurn("A", "chat")!.ended, undefined, "not before the answer is here");
  w.news();
  w.saved[0].answer();
  await settled();
  assert.deepEqual(w.news(), [["settleTurns", "A", "chat", true]], "it counts as ended by then");

  w.registry.setActiveTurn(turn("A", "u", false));
  w.send("journal.event", completed("A", "u"));
  w.news();
  w.saved[1].fail(offline);
  await settled();
  assert.deepEqual(w.news(), []);
  assert.equal(w.registry.getActiveTurn("A", "chat")!.ended, undefined, "the next subscription tells");
});

test("text goes to the chat of its turn, whatever is open", () => {
  const w = windowOf("B");
  w.registry.setActiveTurn(turn("A", "t", true));
  const text = (more: object) => ({ type: "text.delta", sessionId: "s", turnId: "t", text: "One", offset: 0, ...more });
  w.send("harness.event", text({}));
  w.send("harness.event", text({}));
  w.send("harness.event", text({ turnId: "another" }));
  w.send("harness.event", { type: "tool.call", sessionId: "s", turnId: "t", toolCallId: "c", name: "read" });
  assert.deepEqual(w.news(), [
    ["showText", "A", "chat", "One"],
    ["showText", "A", "chat", "One"],
  ]);
});

test("a turn that the host has started is shown at once and again with its saved chat", async () => {
  const w = windowOf("A");
  w.send("harness.event", started("t", "chat"));
  assert.deepEqual(w.news(), [["showTurns"]]);
  assert.equal(w.registry.getActiveTurn("A", "chat")!.turnId, "t");
  // An older list of running turns came in between.
  w.registry.clearActiveTurn("A", "chat");
  w.saved[0].answer();
  await settled();
  assert.deepEqual(w.news(), [["settleTurns", "A", "chat", undefined]]);
  assert.equal(w.registry.getActiveTurn("A", "chat")!.turnId, "t");

  w.send("harness.event", started("t", "chat"));
  w.send("harness.event", started("without a chat"));
  assert.deepEqual([w.news(), w.saved.length], [[], 1], "nothing new");
  w.send("harness.event", started("u", "other"));
  w.saved[1].fail(offline);
  await settled();
  assert.deepEqual(w.news(), [["showTurns"]], "without the saved chat it still runs");
});

test("what waits in a session goes to the project of its stream", () => {
  const w = windowOf("A");
  const queue = [{ turnId: "q", prompt: "Next" }];
  w.send("harness.event", { type: "queue.changed", sessionId: "s", queue });
  w.send("harness.event", { type: "queue.changed", sessionId: "s", queue: [] }, { streamId: "ended" });
  assert.deepEqual(w.news(), [["queue", "A", "s", queue]]);
});

test("a turn that is over without a word in the journal ends with its saved chat, also one that nobody knew", async () => {
  const w = windowOf("A");
  const over = (turnId: string, threadId: string | null = "chat") =>
    w.send("harness.event", { ...started(turnId, "chat"), type: "turn.unrecorded", threadId });
  w.send("harness.event", started("t", "chat"));
  w.saved[0].answer();
  await settled();
  w.news();
  over("t");
  w.saved[1].answer();
  await settled();
  assert.deepEqual(w.news(), [["settleTurns", "A", "chat", true]]);

  w.registry.clearActiveTurn("A", "chat");
  over("queued");
  w.saved[2].answer();
  await settled();
  assert.deepEqual(w.news(), [["settleTurns", "A", "chat", true]]);

  over("without a chat", null);
  w.registry.setActiveTurn(turn("A", "own", true));
  over("own");
  assert.equal(w.saved.length, 3, "the window that waits gets the error itself");
});

test("a saved chat that the host refuses is in the console, and one without a connection is not", async t => {
  const error = t.mock.method(console, "error", () => {});
  const w = windowOf("A");
  w.send("harness.event", started("t", "chat"));
  w.saved[0].fail(offline);
  w.send("harness.event", started("u", "other"));
  w.saved[1].fail(new ClientRpcError({ version: 1, code: "INVALID_REQUEST", message: "Unknown threadId" }));
  await settled();
  assert.deepEqual(
    error.mock.calls.map(call => call.arguments),
    [["The chat of a turn was not read: Unknown threadId"]],
  );
});

test("the events of agents belong to the project of their stream, and those of an ended stream to none", () => {
  const w = windowOf("B");
  w.send("harness.event", started("t", "chat"));
  assert.equal(w.registry.getActiveTurn("A", "chat")!.turnId, "t", "not of the project that is open");
  w.news();
  w.streams = {};
  w.send("harness.event", started("u", "other"));
  w.send("harness.event", { type: "text.delta", sessionId: "s", turnId: "t", text: "One", offset: 0 });
  w.send("harness.wire", { seq: 1, sessionId: "s" });
  assert.deepEqual(w.news(), []);
  assert.deepEqual(Object.keys(w.registry.snapshotActiveTurns()), ["A::chat"]);
});
