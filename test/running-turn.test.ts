// @story US-108
// A chat while its turn runs: what is saved and when, so that a window can be closed, loaded again or away in the
// meantime. The host is a real one with the mock agent; the window is the code of `apps/web` that decides what it sends.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  joinText,
  savedChange,
  withLostAnswer,
  withRunningCard,
  withRunningItems,
} from "../apps/web/src/lib/runningTurn.ts";
import { sendFollowUp } from "../apps/web/src/lib/followUp.ts";
import { answerCardId, ThreadSessionRegistry } from "../apps/web/src/lib/sessionRegistry.ts";
import { HostClient } from "../apps/server/src/index.ts";
import type {
  NormalizedTurnEvent,
  QueuedTurnItem,
  ResearchThread,
  RunningTurn,
  ThreadMessageItem,
} from "../packages/contracts/src/index.ts";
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
type Run = { prompt: string; say: (text: string) => void; end: (outcome?: "completed" | "cancelled") => void };

/** A host whose agent says what the test tells it to, and a session in it. */
async function toldAgent(t: TestContext) {
  const host = await chatHost(t);
  const sessionId = await host.startSession();
  const runs = new Map<string, Run>();
  t.mock.method(AcpTransport.prototype, "runTurn", (opts: Parameters<AcpTransport["runTurn"]>[0]) => {
    let whole = "";
    // As the real one does.
    opts.onEvent({ type: "turn.started", sessionId, turnId: opts.turnId });
    return new Promise(resolve =>
      runs.set(opts.turnId, {
        prompt: opts.prompt,
        say: text => {
          whole += text;
          opts.onEvent({ type: "text.delta", sessionId, turnId: opts.turnId, text });
        },
        end: (outcome = "completed") => resolve({ outcome, text: whole }),
      }),
    );
  });
  t.mock.method(AcpTransport.prototype, "cancelTurn", async (turnId: string) => runs.get(turnId)?.end("cancelled"));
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
      client.request("harness.events.subscribe", { ...params }, { projectId: host.projectId });
    return { client, events, subscribe };
  };
  /** The turn that the host has started from the queue by now. */
  const running = async (turnId: string): Promise<Run> => {
    const limit = Date.now() + 10_000;
    while (!runs.has(turnId)) {
      assert.ok(Date.now() < limit, `The turn ${turnId} has not started`);
      await new Promise(resolve => setImmediate(resolve));
    }
    return runs.get(turnId)!;
  };
  return { ...host, sessionId, start, connect, runs, running };
}
/** Waits until all events that the host has sent so far have arrived. */
const settle = (client: HostClient) => client.request("host.ping", {});

/** What a window has of one chat: its messages and turns, as `store/chats.ts` keeps them. */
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
      if (ev.type === "text.delta") {
        const turn = turns.addText(ev);
        if (turn) items = withRunningCard(items, turn, "Mock");
      } else if (ev.type === "turn.started" && ev.threadId) {
        return turns.startTurn(projectId, { profileId: AGENT, startedAt: 1, ...ev, threadId: ev.threadId });
      }
    },
    /** The chat as the host has it, for a chat with a running turn. */
    settle: (saved: ThreadMessageItem[]) => {
      const chat = (shown: ThreadMessageItem[]) => ({ threadId, items: shown }) as ResearchThread;
      const turn = turns.getActiveTurn(projectId, threadId);
      items = withRunningItems([chat(saved)], [chat(items)], () => turn?.turnId)[0].items;
      draw();
      if (turns.settle(projectId, chat(saved), items)?.answered) {
        const next = turns.getActiveTurn(projectId, threadId);
        items = withRunningItems([chat(saved)], [chat(items)], () => next?.turnId)[0].items;
        draw();
      }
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
  window.take((await first.subscribe()).runningTurns!);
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
  const caught = (await subscribed).runningTurns!;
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

const said = (items: ThreadMessageItem[]) => items.map(it => `${it.kind === "user" ? "user" : it.status}: ${it.body}`);

test("queued and steered messages are in the chat once the agent has them, in its order, also without a window", async t => {
  const { call, connect, harness, journal, messages, openWindow, projectId, runs, running, sessionId, start, threads } =
    await toldAgent(t);
  await (await openWindow()).change(add(message("a", "First")));
  const a = await start("a");
  const window = await connect();
  const ask = (method: string, turnId: string, prompt: string, more: object = {}) =>
    window.client.requestByName<{ status: string; position: number }>(
      method,
      { sessionId, turnId, prompt, awaitCompletion: false, ...more },
      { projectId },
    );
  const second = await ask("harness.turn.queue", "b", "Second", { agentLang: "en" });
  const third = await ask("harness.turn.queue", "c", "Third", { mode: "plan" });
  assert.deepEqual([second.status, second.position, third.status, third.position], ["queued", 1, "queued", 2]);
  assert.deepEqual(said(await messages()), ["user: First"], "nobody has sent them yet");
  // No window is left, and the host goes on.
  window.client.close();

  // The journal has the start of the turn before the chat has its message, and the agent gets it after that.
  const order: string[] = [];
  const { saveMessage } = threads;
  t.mock.method(threads, "saveMessage", (turn: Parameters<typeof saveMessage>[0]) => {
    order.push(`${journal().at(-1)!.type} ${runs.has(turn.turnId)}`);
    saveMessage.call(threads, turn);
  });
  a.say("One");
  a.end();
  const b = await running("b");
  assert.match(b.prompt, /^\[ADEPT Language Policy: [^]*Second$/);
  assert.deepEqual(said(await messages()), ["user: First", "done: One", "user: Second"]);
  assert.deepEqual((await messages()).at(-1), {
    id: "user-b",
    kind: "user",
    title: "RESEARCH · Mock (supervised)",
    body: "Second",
    turnId: "b",
  });

  // Steering stops the running turn and goes before what is in the queue.
  b.say("Tw");
  await call("harness.turn.steer", { sessionId, turnId: "s", prompt: "Instead", awaitCompletion: false });
  const s = await running("s");
  assert.deepEqual(said(await messages()).slice(2), ["user: Second", "cancelled: Tw", "user: Instead"]);
  s.say("Done");
  s.end();
  const c = await running("c");
  c.say("1. Look");
  c.end();
  await harness.closeSession(sessionId);
  assert.deepEqual(said(await messages()).slice(4), ["user: Instead", "done: Done", "user: Third", "done: 1. Look"]);
  const [asked, plan] = (await messages()).slice(-2);
  assert.deepEqual([asked.title, plan.kind, plan.turnId], ["PLAN · Mock (supervised)", "plan", "c"]);
  assert.deepEqual(order, ["TurnStarted false", "TurnStarted false", "TurnStarted false"]);
});

test("the window sends the languages with a queued and a steered message, as with any other", async t => {
  const { connect, messages, openWindow, projectId, running, runs, sessionId, start } = await toldAgent(t);
  await (await openWindow()).change(add(message("a")));
  const a = await start("a");
  const { client } = await connect();
  const next = async (count: number) => {
    const limit = Date.now() + 10_000;
    while (runs.size < count) {
      assert.ok(Date.now() < limit, `Turn ${count} has not started`);
      await settle(client);
    }
    return await running([...runs.keys()][count - 1]);
  };
  const session = { sessionId, mode: "research" } as const;
  const queued = { ...session, prompt: "Queued", agentLang: "ru", manuscriptLang: "en" } as const;
  await sendFollowUp(client, "queue", projectId, queued);
  a.end();
  const second = await next(2);
  assert.match(
    second.prompt,
    /^\[ADEPT Language Policy: Отвечай [^]*manuscript\/LaTeX text in English[^]*\]\n\nQueued$/,
  );
  const steered = { ...session, prompt: "Steered", agentLang: "en", manuscriptLang: "ru" } as const;
  // The host answers when it has the message, and not at the end of the turn: until then the text is in the composer.
  await sendFollowUp(client, "steer", projectId, steered);
  const third = await next(3);
  assert.match(third.prompt, /^\[ADEPT Language Policy: Reply [^]*рукописи и LaTeX на русском[^]*\]\n\nSteered$/);
  third.end();
  // The chat has what the user wrote.
  assert.deepEqual(
    said(await messages()).filter(text => text.startsWith("user")),
    ["user: Derive", "user: Queued", "user: Steered"],
  );
});

test("a queued message that the agent never gets is in the chat with the reason, and does not hold up the next one", async t => {
  const { call, connect, harness, messages, openWindow, runs, running, sessionId, start } = await toldAgent(t);
  const log = t.mock.method(console, "error", () => {});
  const { client, events, subscribe } = await connect();
  await subscribe();
  await (await openWindow()).change(add(message("a")));
  const a = await start("a");
  const queue = (turnId: string, more: object = {}) =>
    call("harness.turn.queue", { sessionId, turnId, prompt: turnId, ...more });
  // The journal has a command with this ID.
  await queue("refused", { requestId: "session" });
  await queue("next");
  await queue("too late");
  a.end();
  await running("next");
  assert.deepEqual(ids(await messages()), ["user-a", "turn-a", "user-refused", "turn-refused", "user-next"]);
  // Its session ends with the queue.
  await harness.closeSession(sessionId);
  const saved = await messages();
  assert.deepEqual(ids(saved).slice(5), ["turn-next", "user-too late", "turn-too late"]);
  assert.deepEqual([...runs.keys()], ["a", "next"]);
  const reasons = new Map([
    ["turn-refused", "Request identity conflict"],
    ["turn-too late", "Session closed"],
  ]);
  for (const [id, reason] of reasons) {
    const { status, errorCode, errorMessage, retryContext } = saved.find(it => it.id === id)!;
    assert.deepEqual([status, errorCode], ["error", "TURN_NOT_SENT"]);
    assert.ok(errorMessage?.includes(reason), errorMessage);
    assert.deepEqual(retryContext, { prompt: id.slice("turn-".length), mode: "research" });
  }
  await settle(client);
  const unrecorded = events.filter(ev => ev.type === "turn.unrecorded").map(ev => ev.turnId);
  assert.deepEqual(unrecorded, ["refused", "too late"]);
  const lines = log.mock.calls.map(({ arguments: args }) => String((args as unknown[])[0]));
  assert.equal(lines.filter(line => line.includes(" TURN_NOT_SENT ")).length, 2);
  assert.ok(!lines.some(line => line.includes("Derive")), "no text of a message is in the log");
});

test("a message that was removed from the queue is never sent, and every window knows what waits", async t => {
  const { call, connect, harness, journal, messages, openWindow, runs, running, sessionId, start, threadId } =
    await toldAgent(t);
  const { client, events, subscribe } = await connect();
  await subscribe();
  await (await openWindow()).change(add(message("a")));
  const a = await start("a");
  const queue = (turnId: string, more: object = {}) =>
    call("harness.turn.queue", { sessionId, turnId, prompt: `Text ${turnId}`, mode: "plan", ...more });
  const unqueue = async (turnId: string) => (await call("harness.turn.unqueue", { sessionId, turnId })).status;
  const names = (waiting: QueuedTurnItem[]) => waiting.map(item => item.turnId);
  const changes = async () => {
    await settle(client);
    return events.splice(0).flatMap(ev => (ev.type === "queue.changed" ? [names(ev.queue)] : []));
  };
  for (const turnId of ["one", "two", "three"]) await queue(turnId, { requestId: `request ${turnId}` });
  const later = await connect();
  const { queuedTurns } = (await later.subscribe()) as { queuedTurns: QueuedTurnItem[] };
  const { queueId: _, enqueuedAt: __, pinnedModel: ___, ...first } = queuedTurns[0];
  assert.deepEqual(first, { sessionId, threadId, turnId: "one", profileId: AGENT, prompt: "Text one", mode: "plan" });
  assert.deepEqual(names(queuedTurns), ["one", "two", "three"]);
  assert.deepEqual(names((await later.subscribe({ sessionId: "other" })).queuedTurns!), []);
  await changes();

  const before = journal().length;
  assert.deepEqual([await unqueue("two"), await unqueue("two")], ["removed", "removed"], "the second click too");
  assert.equal(await unqueue("unknown"), "notQueued");
  assert.equal(await unqueue("a"), "started");
  assert.deepEqual(await changes(), [["one", "three"]]);
  // Its client had no answer and asks again.
  for (const again of [{}, { turnId: undefined, requestId: "request two" }])
    await assert.rejects(queue("two", again), /was removed from the queue/);
  assert.equal(journal().length, before, "it was never a turn");

  a.end();
  (await running("one")).end();
  (await running("three")).end();
  assert.deepEqual([...runs.keys()], ["a", "one", "three"]);
  assert.equal(await unqueue("three"), "started");
  assert.deepEqual(await changes(), [["three"], []]);
  assert.deepEqual(
    (await messages()).filter(it => it.kind === "user").map(it => it.id),
    ["user-a", "user-one", "user-three"],
    "it is not in the chat, also not as failed",
  );
  await harness.closeSession(sessionId);
  assert.deepEqual([await unqueue("one"), await unqueue("two")], ["started", "removed"], "without its session too");
});

test("a message is removed or sent, never both, when its turn comes in the same moment", async t => {
  const { call, runs, running, sessionId, start } = await toldAgent(t);
  const seen = new Set<string>();
  let last = await start("a");
  for (let i = 0; i < 12; i++) {
    const turnId = `next ${i}`;
    await call("harness.turn.queue", { sessionId, turnId, prompt: "Next" });
    const end = async () => {
      for (let step = 0; step < i % 4; step++) await new Promise(resolve => setImmediate(resolve));
      last.end();
    };
    const [{ status }] = await Promise.all([call("harness.turn.unqueue", { sessionId, turnId }), end()]);
    seen.add(status);
    if (status === "removed") {
      last = await start(`after ${i}`);
      assert.ok(!runs.has(turnId), "removed and sent");
    } else {
      assert.equal(status, "started");
      last = await running(turnId);
    }
  }
  assert.ok(seen.has("removed"));
  last.end();
});

test("a message that steers waits before the others if the turn does not stop, and ends with its session as failed", async t => {
  const { call, connect, harness, messages, sessionId, start } = await toldAgent(t);
  t.mock.method(console, "error", () => {});
  t.mock.method(harness, "cancelTurn", async () => {});
  const { client, events, subscribe } = await connect();
  await subscribe();
  await start("a");
  await call("harness.turn.queue", { sessionId, turnId: "queued", prompt: "Later" });
  const steer = () => call("harness.turn.steer", { sessionId, turnId: "steered", prompt: "Instead" });
  assert.deepEqual([(await steer()).status, (await steer()).position], ["queued", 1]);
  assert.deepEqual(
    harness.queuedTurns().map(item => item.turnId),
    ["steered", "queued"],
    "a repeated request does not put it there twice",
  );
  void harness.closeSession(sessionId);
  await settle(client);
  assert.deepEqual(events.filter(ev => ev.type === "queue.changed").at(-1)?.queue, []);
  const { status } = await call("harness.turn.unqueue", { sessionId, turnId: "queued" });
  assert.equal(status, "notQueued", "its card has the reason and Retry");
  assert.deepEqual(
    (await messages()).filter(it => it.errorCode === "TURN_NOT_SENT").map(it => it.id),
    ["turn-steered", "turn-queued"],
  );
});

test("a turn whose end cannot be saved does not stay running, and the log says why", async t => {
  const { connect, messages, openWindow, project, start } = await toldAgent(t);
  const log = t.mock.method(console, "error", () => {});
  const { client, events, subscribe } = await connect();
  await subscribe();
  await (await openWindow()).change(add(message("t")));
  const run = await start("t");
  const { commit } = project;
  t.mock.method(project, "commit", (command: Parameters<typeof commit>[0]) => {
    if (command.type === "TurnCompleted") throw Error("database or disk is full");
    return commit.call(project, command);
  });
  run.end();
  const limit = Date.now() + 10_000;
  while (!events.some(ev => ev.type === "turn.unrecorded" && ev.turnId === "t")) {
    assert.ok(Date.now() < limit, "The window was not told");
    await settle(client);
  }
  const answer = (await messages()).at(-1)!;
  assert.deepEqual([answer.id, answer.status, answer.errorMessage], ["turn-t", "error", "database or disk is full"]);
  assert.match(String((log.mock.calls.at(-1)!.arguments as unknown[])[0]), / TURN_NOT_RECORDED .*disk is full/);
});

test("a blank message is refused before the running turn is stopped or anything is queued", async t => {
  const { call, harness, journal, messages, openWindow, runs, running, sessionId, start } = await toldAgent(t);
  await (await openWindow()).change(add(message("a")));
  const a = await start("a");
  const before = journal().length;
  for (const method of ["harness.turn.queue", "harness.turn.steer"]) {
    for (const prompt of ["", " ", "\n\t"]) {
      const refused = call(method, { sessionId, turnId: "blank", prompt, awaitCompletion: false });
      await assert.rejects(refused, { message: "Prompt must be a non-empty string" }, method);
      const live = harness["sessions"].get(sessionId)!;
      assert.deepEqual([live.turnQueue.length, live.steering], [0, false], method);
    }
  }
  assert.equal(journal().length, before);
  assert.deepEqual(
    harness.runningTurns().map(turn => turn.turnId),
    ["a"],
  );

  // The turn goes on to its own end, and the next message is not held up.
  await call("harness.turn.queue", { sessionId, turnId: "next", prompt: "Next" });
  a.say("One");
  a.end();
  (await running("next")).end();
  assert.deepEqual(said(await messages()).slice(0, 3), ["user: Derive", "done: One", "user: Next"]);
  assert.deepEqual([...runs.keys()], ["a", "next"]);
});

test("a repeated request sends nothing twice, and a message that the window saves too is there once", async t => {
  const { call, harness, messages, openWindow, runs, running, sessionId, start } = await toldAgent(t);
  const window = await openWindow();
  await window.change(add(message("a")));
  const a = await start("a");
  const queue = (more: object) => call("harness.turn.queue", { sessionId, prompt: "Next", ...more });
  const refused = (method: string, turnId: string) =>
    assert.rejects(call(method, { sessionId, turnId, prompt: "Next" }), /already sent/, `${method} ${turnId}`);

  const first = await queue({ turnId: "b" });
  await queue({ requestId: "r" });
  assert.deepEqual(await queue({ turnId: "b" }), first);
  assert.equal((await queue({ requestId: "r" })).position, 2);
  assert.equal(harness["sessions"].get(sessionId)!.turnQueue.length, 2);
  await refused("harness.turn.queue", "a");
  // This one would first stop the turn that it is.
  await refused("harness.turn.steer", "a");
  assert.equal(harness.runningTurns().length, 1);

  // One window has saved its message before the turn starts, under an ID of its own, and another one after that.
  const own = (turnId: string) => ({ ...message(turnId, "Next"), id: `own-${turnId}` });
  await window.change(add(own("b")));
  a.end();
  const b = await running("b");
  assert.deepEqual(ids(await messages()), ["user-a", "turn-a", "own-b"]);
  b.end();
  while (runs.size < 3) await new Promise(resolve => setImmediate(resolve));
  const [, , unnamed] = [...runs.keys()];
  await window.change(add(own(unnamed)));
  assert.deepEqual(ids(await messages()), ["user-a", "turn-a", "own-b", "turn-b", `own-${unnamed}`]);
  runs.get(unnamed)!.end();
  await harness["sessions"].get(sessionId)!.activeTurnPromise;
  for (const method of ["harness.turn.send", "harness.turn.queue", "harness.turn.steer"]) await refused(method, "b");
  assert.equal(runs.size, 3);
  assert.equal((await messages()).length, 6);
});

test("a window shows a turn from the queue as it runs, also when it starts before the answer of the last one is here", async t => {
  const { call, connect, messages, openWindow, projectId, running, sessionId, start, threadId } = await toldAgent(t);
  await (await openWindow()).change(add(message("a")));
  const a = await start("a");
  const { client, events, subscribe } = await connect();
  await subscribe();
  // `sender` has sent the first turn and waits for its answer, `watcher` has not.
  const [sender, watcher] = [chatWindow(projectId, threadId), chatWindow(projectId, threadId)];
  for (const window of [sender, watcher]) window.load(await messages());
  watcher.take([{ sessionId, turnId: "a", threadId, profileId: AGENT, startedAt: 1, textStart: 0, text: "" }]);
  sender.take([{ sessionId, turnId: "a", threadId, profileId: AGENT, startedAt: 1, textStart: 0, text: "" }]);
  sender.turns.getActiveTurn(projectId, threadId)!.awaited = true;

  for (const turnId of ["b", "c"]) await call("harness.turn.queue", { sessionId, turnId, prompt: turnId });
  a.say("One");
  a.end();
  const b = await running("b");
  b.say("Two");
  await settle(client);
  for (const window of [sender, watcher]) {
    for (const ev of events) window.onEvent(ev);
    assert.equal(window.onEvent(events.find(ev => ev.type === "turn.started" && ev.turnId === "b")!), undefined);
    window.settle(await messages());
  }
  const first = ["user: Derive", "done: One", "user: b", "streaming: Two"];
  assert.deepEqual(said(watcher.items()), first);
  assert.equal(watcher.turns.getActiveTurn(projectId, threadId)!.turnId, "b");
  // The answer of its request replaces the card, and only then the next turn is the running one.
  assert.deepEqual(said(sender.items()), ["user: Derive", "streaming: One", "user: b"]);
  assert.equal(sender.turns.getActiveTurn(projectId, threadId)!.turnId, "a");
  // Both turns after it can be over by then.
  events.length = 0;
  b.end();
  const c = await running("c");
  c.say("Three");
  await settle(client);
  for (const window of [sender, watcher]) {
    for (const ev of events) window.onEvent(ev);
    window.settle(await messages());
  }
  sender.turns.clearActiveTurn(projectId, threadId);
  assert.equal(sender.turns.getActiveTurn(projectId, threadId)!.turnId, "c", "not the one that has ended");
  sender.settle(await messages());
  const second = ["user: Derive", "done: One", "user: b", "done: Two", "user: c", "streaming: Three"];
  for (const window of [sender, watcher]) assert.deepEqual(said(window.items()), second);

  c.end();
  await settle(client);
  for (const window of [sender, watcher]) {
    window.settle(await messages());
    assert.deepEqual(said(window.items()), [...second.slice(0, 5), "done: Three"]);
    assert.equal(window.turns.getActiveTurn(projectId, threadId), undefined);
  }

  // A window that comes back while its own chat still has the old messages.
  await call("harness.turn.queue", { sessionId, turnId: "d", prompt: "d", awaitCompletion: false });
  const d = await running("d");
  watcher.take((await subscribe()).runningTurns!);
  watcher.settle(await messages());
  assert.deepEqual(said(watcher.items()).slice(-2), ["user: d", "thinking: "]);
  d.end();
});
