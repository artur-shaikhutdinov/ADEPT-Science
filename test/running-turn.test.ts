// A chat while its turn runs: what is saved and when, so that a window can be closed, loaded again or away in the
// meantime. The host is a real one with the mock agent; the window is the code of `apps/web` that decides what it sends.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { joinText, savedChange, withLostAnswer, withRunningCard } from "../apps/web/src/lib/runningTurn.ts";
import { answerCardId, ThreadSessionRegistry } from "../apps/web/src/lib/sessionRegistry.ts";
import { HostClient } from "../apps/server/src/index.ts";
import type { NormalizedTurnEvent, RunningTurn, ThreadMessageItem } from "../packages/contracts/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { AcpTransport, InMemoryKeychainBackend, TURN_TEXT_LIMIT } from "../packages/harness/src/index.ts";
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

  // A window has given this turn up: the answer replaces that card, although a plan has another ID.
  await window.change(add(message("plan"), card("plan", { status: "error" })));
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

type Subscription = { streamId: string; runningTurns: RunningTurn[] };
type Run = { say: (text: string) => void; end: () => void };

/** A host whose agent says what the test tells it to, and a session in it. */
async function toldAgent(t: TestContext) {
  const host = await chatHost(t);
  const sessionId = await host.startSession();
  const runs = new Map<string, Run>();
  t.mock.method(AcpTransport.prototype, "runTurn", (opts: Parameters<AcpTransport["runTurn"]>[0]) => {
    let whole = "";
    return new Promise(resolve =>
      runs.set(opts.turnId, {
        say: text => {
          whole += text;
          opts.onEvent({ type: "text.delta", sessionId, turnId: opts.turnId, text });
        },
        end: () => resolve({ outcome: "completed", text: whole }),
      }),
    );
  });
  const { call, threadId } = host;
  const start = async (turnId: string, more: object = { threadId }): Promise<Run> => {
    await call("harness.turn.send", { sessionId, turnId, prompt: "Derive", awaitCompletion: false, ...more });
    return runs.get(turnId)!;
  };
  const connect = async () => {
    const { client } = await HostClient.connect({
      hostDir: host.server.hostDir,
      transport: "ws",
      clientKind: "test",
    });
    t.after(() => client.close());
    const events: NormalizedTurnEvent[] = [];
    client.onAnyEvent(ev => events.push(ev.payload as NormalizedTurnEvent));
    const subscribe = (params: object = {}) =>
      client.request<Subscription>("harness.events.subscribe", { ...params }, { projectId: host.projectId });
    return { client, events, subscribe };
  };
  return { ...host, sessionId, start, connect };
}
/** Waits until all events that the host has sent so far have arrived. */
const settle = (client: HostClient) => client.request("host.ping", {});

/** What a window has of one chat: its messages and turns, as `App.tsx` keeps them. */
function chatWindow(projectId: string, threadId: string) {
  const turns = new ThreadSessionRegistry();
  let items: ThreadMessageItem[] = [];
  const draw = () => {
    const turn = turns.getActiveTurn(projectId, threadId);
    if (turn) items = withRunningCard(items, turn, "Mock");
  };
  return {
    turns,
    draw,
    load: (saved: ThreadMessageItem[]) => {
      items = saved;
      draw();
    },
    onEvent: (ev: NormalizedTurnEvent) => {
      if (ev.type === "text.delta" && turns.addText(ev)) draw();
    },
    take: (runningTurns: RunningTurn[]) => {
      turns.takeRunningTurns(projectId, runningTurns);
      draw();
    },
    card: () => items.find(it => it.kind === "assistant"),
    items: () => items,
  };
}

test("a window that subscribes during a turn has its whole text once, whenever the text comes", async t => {
  const { harness, messages, projectId, start, connect, openWindow, threadId } = await toldAgent(t);
  await (await openWindow()).change(add(message("t")));
  const run = await start("t");
  const first = await connect();
  const window = chatWindow(projectId, threadId);
  window.load(await messages());
  window.take((await first.subscribe()).runningTurns);
  run.say("away: 𝜔₀ ");
  await settle(first.client);
  first.events.forEach(window.onEvent);
  assert.equal(window.card()?.body, "away: 𝜔₀ ");

  // It loses the connection and comes back. `reloaded` has nothing but what the host gives it.
  first.client.close();
  run.say("missed ");
  const again = await connect();
  const reloaded = chatWindow(projectId, threadId);
  reloaded.load(await messages());

  const { runningTurns } = harness;
  t.mock.method(harness, "runningTurns", (sessionId?: string) => {
    const answer = runningTurns.call(harness, sessionId);
    // After the subscription, but before its answer is sent.
    queueMicrotask(() => run.say("during "));
    return answer;
  });
  const subscribed = again.subscribe();
  run.say("before ");
  const { runningTurns: caught } = await subscribed;
  run.say("after ");
  await settle(again.client);
  assert.deepEqual(
    caught.map(({ startedAt, ...turn }) => ({ ...turn, startedAt: typeof startedAt })),
    [
      {
        sessionId: caught[0].sessionId,
        turnId: "t",
        threadId,
        profileId: AGENT,
        startedAt: "number",
        textStart: 0,
        text: "away: 𝜔₀ missed before ",
      },
    ],
  );
  assert.deepEqual(
    again.events.map(ev => ev.type === "text.delta" && [ev.offset, ev.text]),
    [
      ["away: 𝜔₀ missed before ".length, "during "],
      ["away: 𝜔₀ missed before during ".length, "after "],
    ],
  );
  const whole = "away: 𝜔₀ missed before during after ";
  for (const [name, win] of Object.entries({ window, reloaded })) {
    win.take(caught);
    // A second stream of the same project brings each event once more.
    for (const ev of again.events) [ev, ev].forEach(win.onEvent);
    const { body, status, turnId, missingChars } = win.card()!;
    assert.deepEqual([body, status, turnId, missingChars], [whole, "streaming", "t", undefined], name);
    win.take(caught);
    assert.equal(win.card()!.body, whole, `${name}: the older text again`);
  }
  assert.deepEqual(ids(reloaded.items()), ["user-t", "turn-t"]);
  run.end();
});

test("the text joins at its offset: nothing twice, and a gap is said and not closed", () => {
  const known = { textStart: 2, text: "cdef" };
  const rows: [text: string, offset: number | undefined, joined: typeof known][] = [
    ["gh", 6, { textStart: 2, text: "cdefgh" }],
    ["efgh", 4, { textStart: 2, text: "cdefgh" }],
    ["de", 3, known],
    ["cdef", 2, known],
    // Beyond the limit of the host the text begins later than what the window has ends.
    ["ij", 8, { textStart: 8, text: "ij" }],
    // A host from before the offsets.
    ["gh", undefined, { textStart: 2, text: "cdefgh" }],
    ["", 6, known],
  ];
  for (const [text, offset, joined] of rows)
    assert.deepEqual(joinText(known, text, offset), joined, `${text} ${offset}`);

  const shown = (live: typeof known) => {
    const turn = { cardId: "turn-t", turnId: "t", startedAt: 1, live };
    return withRunningCard([message("t"), check("cas")], turn, "Mock");
  };
  assert.deepEqual(ids(shown(known)), ["user-t", "turn-t", "cas"]);
  assert.deepEqual([shown(known)[1].missingChars, shown(known)[1].status], [2, "streaming"]);
  assert.equal(shown({ textStart: 0, text: "" })[1].status, "thinking");
  const turn = { cardId: "turn-q", turnId: "q", startedAt: 1, live: known };
  assert.deepEqual(
    ids(withRunningCard([message("t")], turn, "Mock")),
    ["user-t"],
    "a turn that this chat does not show",
  );
});

test("the host keeps the end of a long text, says what is missing, and drops all of it with the turn", async t => {
  const { journal, harness, messages, openWindow, sessionId, start } = await toldAgent(t);
  const chat = await openWindow();
  await chat.change(add(message("long")));
  const run = await start("long");
  const live = harness["sessions"].get(sessionId)!;
  const turn = live.activeTurn!;
  const line = "0123456789abcdef".repeat(1024);
  const lines = (TURN_TEXT_LIMIT / line.length) * 5;
  const heads: string[] = [];
  for (let i = 0; i < lines; i++) {
    const head = `<${i}>`;
    heads.push(head);
    run.say(head + line);
    const [{ textStart, text }] = harness.runningTurns();
    const length = heads.join("").length + (i + 1) * line.length;
    assert.equal(textStart + text.length, length, "it always ends where the turn is");
    assert.equal(text.length, Math.min(length, TURN_TEXT_LIMIT));
    assert.ok(turn.text["kept"].length <= 2 * TURN_TEXT_LIMIT, "in memory too");
  }
  const [{ textStart, text }] = harness.runningTurns();
  assert.equal(textStart, heads.join("").length + lines * line.length - TURN_TEXT_LIMIT);
  assert.ok(text.endsWith(`<${lines - 1}>${line}`));
  assert.deepEqual(harness.runningTurns("another session"), []);
  assert.equal(harness.runningTurns(sessionId).length, 1);

  const ended = live.activeTurnPromise;
  run.end();
  await ended;
  assert.deepEqual([harness.runningTurns(), live.activeTurn], [[], null]);
  const answer = (await messages()).at(-1)!;
  assert.equal(answer.missingChars, undefined, "the result of the turn has all of it");
  assert.equal(answer.body.length, heads.join("").length + lines * line.length);
  // The end of the turn names the text by its digest, and nothing else of it is in the journal.
  assert.ok(!JSON.stringify(journal()).includes("0123456789abcdef"));
});

test("a turn that fails keeps the text that the host still has, and says what is missing", async t => {
  const { call, openWindow, messages, startSession, threadId } = await chatHost(t);
  const sessionId = await startSession();
  await (await openWindow()).change(add(message("t")));
  t.mock.method(AcpTransport.prototype, "runTurn", async (opts: Parameters<AcpTransport["runTurn"]>[0]) => {
    const say = (text: string) => opts.onEvent({ type: "text.delta", sessionId, turnId: "t", text });
    say("lost ");
    say("x".repeat(TURN_TEXT_LIMIT));
    throw new Error("The agent is gone");
  });
  await assert.rejects(call("harness.turn.send", { sessionId, turnId: "t", threadId, prompt: "Derive" }));
  const { body, status, errorMessage, missingChars } = (await messages()).at(-1)!;
  assert.deepEqual([body.length, status, missingChars], [TURN_TEXT_LIMIT, "error", 5]);
  assert.match(errorMessage!, /The agent is gone/);
});

test("a window ends a turn that it does not wait for only once the host has the answer or the turn is gone", async t => {
  const { harness, messages, projectId, sessionId, start, threadId, openWindow } = await toldAgent(t);
  await (await openWindow()).change(add(message("t")));
  const run = await start("t");
  const window = chatWindow(projectId, threadId);
  const { turns } = window;
  const saved = async () => ({ threadId, items: await messages() }) as Parameters<typeof turns.settle>[1];
  window.load(await messages());
  window.take(harness.runningTurns());
  assert.equal(turns.settle(projectId, await saved(), window.items()), null, "still running");
  const byOldWindow = { ...(await saved()), items: window.items() };
  assert.equal(turns.settle(projectId, byOldWindow, window.items()), null, "its card so far is not the answer");
  assert.ok(turns.getActiveTurn(projectId, threadId));

  run.say("T = 2");
  run.end();
  await harness.closeSession(sessionId);
  // The answer is there even if this window has not been told of the end.
  assert.deepEqual(turns.settle(projectId, await saved(), window.items()), { turnId: "t", answered: true });
  assert.equal(turns.getActiveTurn(projectId, threadId), undefined);

  const own = (turnId: string, awaited: boolean) =>
    turns.setActiveTurn({
      projectId,
      threadId,
      turnId,
      awaited,
      sessionId,
      cardId: answerCardId(turnId),
      startedAt: 1,
      profileId: AGENT,
      live: { textStart: 0, text: "" },
    });
  const gone = { threadId, items: [message("gone")] } as Parameters<typeof turns.settle>[1];
  const shown = [message("gone"), card("gone", { status: "streaming", body: "T" })];
  // This window waits for the answer of its request: a list without the turn says nothing yet.
  own("gone", true);
  turns.takeRunningTurns(projectId, []);
  assert.equal(turns.settle(projectId, gone, shown), null);
  const answered = { ...gone, items: [message("gone"), card("gone", { status: "done" })] };
  assert.equal(turns.settle(projectId, answered, shown), null, "its request brings the answer");
  // It has lost the connection, and the host does not know the turn any more: it was started again.
  own("gone", false);
  turns.takeRunningTurns("another project", []);
  assert.equal(turns.settle(projectId, gone, shown), null);
  turns.takeRunningTurns(projectId, []);
  assert.deepEqual(turns.settle(projectId, gone, shown), { turnId: "gone", answered: false });
  const lost = withLostAnswer(shown, "gone", "No answer");
  assert.deepEqual([lost[1].status, lost[1].errorMessage, lost[1].body], ["error", "No answer", "T"]);
  assert.deepEqual(savedChange(shown, lost)!.changed, ["user-gone", "turn-gone"], "both, for neither may be saved");

  // A turn from the queue has no message in the chat.
  own("queued", false);
  assert.equal(turns.settle(projectId, gone, shown), null);
  assert.equal(turns.getActiveTurn(projectId, threadId), undefined);
});

test("a turn that this window waits for is not replaced by another one, and a turn without a chat is not shown", () => {
  const turns = new ThreadSessionRegistry();
  const running = (turnId: string, threadId: string | null): RunningTurn => ({
    sessionId: `s-${turnId}`,
    turnId,
    threadId,
    profileId: AGENT,
    startedAt: 1,
    textStart: 0,
    text: turnId,
  });
  turns.takeRunningTurns("p", [running("a", "chat"), running("b", null)]);
  assert.deepEqual(Object.keys(turns.snapshotActiveTurns()), ["p::chat"]);
  assert.equal(turns.addText({ sessionId: "s-a", turnId: "earlier", text: "x", offset: 1 }), undefined);
  turns.getActiveTurn("p", "chat")!.awaited = true;
  turns.takeRunningTurns("p", [running("c", "chat")]);
  assert.equal(turns.getActiveTurn("p", "chat")!.turnId, "a");
  turns.getActiveTurn("p", "chat")!.awaited = false;
  turns.takeRunningTurns("p", [running("c", "chat")]);
  assert.equal(turns.getActiveTurn("p", "chat")!.turnId, "c");
});
