import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { runTurn, type TurnRequest } from "../apps/web/src/lib/runTurn.ts";
import { sessionKeyOf, type TurnAgent } from "../apps/web/src/lib/turns.ts";
import { setAlert, useBanners } from "../apps/web/src/store/banners.ts";
import { ClientRpcError } from "../apps/web/src/transport/client.ts";
import {
  app,
  chat,
  chatsOf,
  data,
  fakeHost,
  itemsOf,
  openTwoProjects,
  runningTurn,
  settled,
  text,
} from "./web-command-fixture.ts";

// A turn from the message to its end (R4, #64): the cards in its chat, whatever is open by then.

const CHAT = "chat of A";
const agent: TurnAgent = { profileId: "codex", model: "m1", permissionMode: "supervised" };
const request: TurnRequest = {
  text: "  Do it ",
  mode: "research",
  agreePlanFirst: false,
  agentLang: "en",
  manuscriptLang: "ru",
  agentName: "Codex",
  models: { profileId: "codex", models: [{ id: "m1", label: "Model One" }], resolvedDefaultModel: "m0" } as never,
};

beforeEach(() => {
  openTwoProjects();
  useBanners.setState(useBanners.getInitialState(), true);
});

/** Sends a message in the chat of A. Its session is known already. */
async function turn(
  more: {
    request?: Partial<TurnRequest>;
    agent?: Partial<TurnAgent>;
    session?: boolean;
    /** While the results are read again. */
    results?: () => Promise<void>;
  } = {},
) {
  const host = fakeHost();
  const { registry, chats, shown, showTurns } = chatsOf(host);
  const calls: string[] = [];
  const own = { ...agent, ...more.agent };
  const key = sessionKeyOf("A", CHAT, own);
  if (more.session !== false) registry.setSession(key, "s");
  const done = host.dispatch(command =>
    runTurn(
      command,
      CHAT,
      own,
      { ...request, ...more.request },
      {
        registry,
        chats,
        showTurns,
        t: text,
        loadModels: id => void calls.push(`models ${id}`),
        refreshResults: async id => {
          calls.push(`results ${id}`);
          await more.results?.();
        },
        refreshInbox: async () => void calls.push("inbox"),
      },
    ),
  );
  /** The next request that is not for saving a chat. */
  const next = async (method: string) => {
    await settled();
    while (host.sent[0]?.method === "thread.update") host.sent.shift();
    return await host.next(method);
  };
  /** The message as the host gets it. */
  const send = async () => {
    if (more.session !== false) (await next("harness.session.list")).ok({ sessions: [] });
    return await next("harness.turn.send");
  };
  const answer = () => itemsOf("A", CHAT)?.at(-1);
  return { ...host, registry, chats, shown, calls, key, done, next, send, answer };
}
const failure = (code: string) => new ClientRpcError({ version: 1, code, message: `${code}!` } as never);

test("a message and the card of its answer are in the chat at once, and only the message is saved", async () => {
  const w = await turn();
  const [asked, card] = itemsOf("A", CHAT)!;
  assert.deepEqual([w.sent[0].method, w.sent[0].params.changed], ["thread.update", [asked.id]]);
  assert.deepEqual([asked.kind, asked.body, asked.title], ["user", "Do it", "RESEARCH · Codex (supervised)"]);
  assert.deepEqual([card.kind, card.status, card.title, card.body], ["assistant", "thinking", "Codex · m1", ""]);
  assert.deepEqual([asked.turnId, card.id], [card.turnId, `turn-${card.turnId}`]);
  assert.deepEqual(card.retryContext, { prompt: "Do it", mode: "research" });
  assert.equal(w.registry.getActiveTurn("A", CHAT)?.sessionId, "s");
  const sent = await w.send();
  assert.equal(sent.params.turnId, card.turnId);
  assert.deepEqual(
    [sent.params.prompt, sent.params.mode, sent.params.agentLang, sent.params.manuscriptLang],
    ["Do it", "research", "en", "ru"],
  );
  assert.equal(sent.params.mutating, undefined);
  assert.deepEqual(w.shown, [[card.turnId], [card.turnId]]);
});

test("the answer goes to its chat while another project is open, whole, with the model that has written it", async () => {
  const w = await turn();
  const sent = await w.send();
  data().openProject("B");
  w.chats.showTurn({ ...w.registry.getActiveTurn("A", CHAT)!, live: { textStart: 4, text: "part" } });
  sent.ok({
    turnId: "of the host",
    outcome: "completed",
    text: "the whole part",
    requestedModel: "m1",
    resolvedModel: " m2 ",
    modelSelectionVerified: true,
    modelVerificationReason: "seen",
  });
  await w.done;
  const { elapsedMs, startedAt, id, ...card } = w.answer()!;
  assert.deepEqual(card, {
    kind: "assistant",
    title: "Codex · m2",
    body: "the whole part",
    status: "done",
    turnId: "of the host",
    missingChars: undefined,
    retryContext: { prompt: "Do it", mode: "research" },
    modelProvenance: {
      requestedModel: "m1",
      resolvedModel: "m2",
      displayLabel: "m2",
      verified: true,
      warning: "seen",
    },
  });
  assert.equal(typeof elapsedMs, "number");
  assert.equal(itemsOf("A", CHAT)?.length, 2);
  assert.equal(itemsOf("B", "chat of B")?.length, 0);
  assert.deepEqual(w.calls, ["models codex", "inbox"]);
  assert.deepEqual([w.registry.getActiveTurn("A", CHAT), w.shown.at(-1), w.errors], [undefined, [], []]);
  const save = w.sent.find(r => r.method === "thread.update")!;
  assert.deepEqual([save.meta, save.params.changed], [{ projectId: "A" }, [id]]);
});

test("the results are read again if the project is still open", async () => {
  const w = await turn();
  (await w.send()).ok({ outcome: "completed", text: "done" });
  await w.done;
  assert.deepEqual(w.calls, ["models codex", "results A", "inbox"]);
});

for (const [code, alert] of [
  [
    "CORRUPT_STORE",
    {
      projectId: "A",
      text: text("center.resultsNotRead", { message: "hostError.CORRUPT_STORE (CORRUPT_STORE · CORRUPT_STORE!)" }),
    },
  ],
  // The window says that it has no connection, and reads all again when it has one.
  ["TRANSPORT_ERROR", null],
] as const) {
  test(`an answer stays as it is if the results cannot be read after it: ${code}`, async () => {
    const w = await turn({ results: () => Promise.reject(failure(code)) });
    (await w.send()).ok({ outcome: "completed", text: "Done" });
    await w.done;
    const { status, body, errorMessage } = w.answer()!;
    assert.deepEqual([status, body, errorMessage], ["done", "Done", undefined]);
    assert.equal(w.registry.getActiveTurn("A", CHAT), undefined);
    assert.deepEqual([useBanners.getState().alert, w.calls.at(-1)], [alert, "inbox"]);
  });
}

test("what the window has seen stays if the result has less, and says what is missing", async () => {
  const w = await turn();
  const sent = await w.send();
  w.chats.showTurn({ ...w.registry.getActiveTurn("A", CHAT)!, live: { textStart: 7, text: "much more" } });
  sent.ok({ outcome: "completed", text: "less" });
  await w.done;
  assert.deepEqual([w.answer()?.body, w.answer()?.missingChars], ["much more", 7]);
});

test("the title has the label of a known model, and the default model if none is chosen", async () => {
  const known = await turn();
  (await known.send()).ok({ outcome: "completed", requestedModel: "m1" });
  await known.done;
  assert.equal(known.answer()?.title, "Codex · Model One");
  assert.equal(known.answer()?.modelProvenance?.verified, false);

  openTwoProjects();
  const byDefault = await turn({ agent: { model: "" } });
  assert.equal(byDefault.answer()?.title, "Codex · m0");
  (await byDefault.send()).ok({ outcome: "completed" });
  await byDefault.done;
  assert.deepEqual([byDefault.answer()?.title, byDefault.answer()?.modelProvenance], ["Codex · m0", undefined]);

  openTwoProjects();
  const unknown = await turn({ agent: { model: "" }, request: { models: undefined } });
  assert.equal(unknown.answer()?.title, "Codex");
});

for (const [outcome, status] of [
  ["cancelled", "cancelled"],
  ["failed", "error"],
  ["stop_unconfirmed", "error"],
] as const) {
  test(`a turn with the outcome ${outcome} says so on its card and does not read the models again`, async () => {
    const w = await turn();
    (await w.send()).ok({ outcome, text: "", error: "why", errorCode: "CODE" });
    await w.done;
    const { status: shown, errorMessage, errorCode } = w.answer()!;
    assert.deepEqual([shown, errorMessage, errorCode], [status, "why", "CODE"]);
    assert.deepEqual(w.calls, ["results A", "inbox"]);
  });
}

test("an empty error is none, and a model that is not found asks for the models", async () => {
  const w = await turn();
  (await w.send()).ok({ outcome: "failed", error: " ", errorCode: "modelNotFound" });
  await w.done;
  assert.equal("errorMessage" in w.answer()!, false);
  assert.deepEqual(w.calls, ["models codex", "results A", "inbox"]);
});

test("a turn is over here as soon as its answer is shown, so that a plan can be approved at once", async () => {
  const results = Promise.withResolvers<void>();
  const w = await turn({ request: { mode: "plan" }, results: () => results.promise });
  const plan = { planId: "p", title: "Steps", status: "pending" };
  (await w.send()).ok({ outcome: "completed", text: "1. First", proposedPlan: plan });
  await settled();
  assert.deepEqual([w.answer()?.kind, w.calls.at(-1)], ["plan", "results A"], "they are still being read");
  assert.equal(w.registry.getActiveTurn("A", CHAT), undefined);
  assert.deepEqual(w.shown.at(-1), []);
  results.resolve();
  await w.done;
});

test("a plan takes the place of the answer and keeps the text of the agent", async () => {
  const w = await turn();
  const proposedPlan = { planId: "p", title: "Steps" };
  (await w.send()).ok({ turnId: "h", outcome: "completed", text: "raw", proposedPlan });
  await w.done;
  const { elapsedMs, modelProvenance, ...card } = w.answer()!;
  assert.deepEqual(card, {
    id: "plan-p",
    kind: "plan",
    title: "Steps",
    body: "raw",
    status: "done",
    turnId: "h",
    plan: proposedPlan,
    retryContext: { prompt: "Do it", mode: "research" },
  });
  assert.equal(itemsOf("A", CHAT)?.length, 2);
});

for (const [what, more, id] of [
  ["answer", {}, "turn-h"],
  ["plan", { proposedPlan: { planId: "p", title: "Steps" } }, "plan-p"],
] as const) {
  test(`the ${what} is added if its card is not in the chat any more`, async () => {
    const w = await turn();
    const sent = await w.send();
    app().setProjectThreads("A", [chat(CHAT)]);
    sent.ok({ turnId: "h", outcome: "completed", text: "raw", ...more });
    await w.done;
    assert.deepEqual(
      itemsOf("A", CHAT)?.map(it => [it.id, it.body, it.status]),
      [[id, "raw", "done"]],
    );
  });
}

test("if the connection is lost after the message was sent, the turn goes on without an error", async () => {
  const w = await turn();
  (await w.send()).fail(failure("TRANSPORT_ERROR"));
  await w.done;
  assert.equal(w.answer()?.status, "thinking");
  assert.equal(w.registry.getActiveTurn("A", CHAT)?.awaited, false);
  assert.deepEqual([useBanners.getState().alert, w.calls, w.errors], [null, [], []]);
  assert.equal(w.shown.at(-1)?.length, 1);
});

test("if it is lost before that, the turn has not begun", async () => {
  const w = await turn({ session: false });
  data().openProject("B");
  (await w.next("harness.session.start")).fail(failure("TRANSPORT_ERROR"));
  await w.done;
  const { status, errorMessage, retryContext } = w.answer()!;
  const lost = "hostError.TRANSPORT_ERROR (TRANSPORT_ERROR · TRANSPORT_ERROR!)";
  assert.deepEqual([status, errorMessage, retryContext?.prompt], ["error", lost, "Do it"]);
  assert.deepEqual(useBanners.getState().waiting, [{ projectId: "A", text: lost }]);
  assert.equal(w.registry.getActiveTurn("A", CHAT), undefined);
});

test("a session that the host does not have any more is forgotten, and after another error it stays", async () => {
  for (const [code, session] of [
    ["HARNESS_UNAVAILABLE", undefined],
    ["OTHER", "s"],
  ] as const) {
    openTwoProjects();
    const w = await turn();
    (await w.send()).fail(failure(code));
    await w.done;
    assert.deepEqual([w.registry.getSession(w.key), w.answer()?.status], [session, "error"]);
  }
});

test("the turn has the session that was started for it, also if the start took a while", async () => {
  const w = await turn({ session: false });
  const session = () => w.registry.getActiveTurn("A", CHAT)?.sessionId;
  assert.equal(session(), "");
  (await w.next("harness.session.start")).ok({ sessionId: "new" });
  await w.next("harness.turn.send");
  assert.equal(session(), "new");
});

test("an error changes only the card of its turn", async () => {
  const before = { id: "turn-before", kind: "assistant", title: "", body: "done", status: "done" };
  app().setProjectThreads("A", [chat(CHAT, [before])], CHAT);
  const w = await turn();
  (await w.send()).fail(failure("OTHER"));
  await w.done;
  assert.deepEqual(
    itemsOf("A", CHAT)?.map(it => it.status),
    ["done", undefined, "error"],
  );
});

test("an error adds no card to a chat that does not have it any more", async () => {
  const w = await turn();
  const sent = await w.send();
  app().setProjectThreads("A", [chat(CHAT)]);
  sent.fail(failure("OTHER"));
  await w.done;
  assert.deepEqual(itemsOf("A", CHAT), []);
});

test("the turn that the host has started from the queue meanwhile is next, with the text that has come", async () => {
  const w = await turn();
  const sent = await w.send();
  w.chats.changeItems("A", CHAT, prev => [...prev, { id: "user-q", kind: "user", title: "", body: "", turnId: "q" }]);
  w.registry.startTurn("A", { sessionId: "s", threadId: CHAT, turnId: "q", profileId: "codex", startedAt: 2 });
  w.registry.addText({ sessionId: "s", turnId: "q", text: "next" });
  sent.ok({ outcome: "completed", text: "first" });
  await w.done;
  assert.deepEqual(
    itemsOf("A", CHAT)?.map(it => [it.kind, it.body, it.status]),
    [
      ["user", "Do it", undefined],
      ["assistant", "first", "done"],
      ["user", "", undefined],
      ["assistant", "next", "streaming"],
    ],
  );
  assert.deepEqual(w.shown.at(-1), ["q"]);
});

test("the card says which model the agent was asked for, also if the user chose none", async () => {
  const w = await turn({ agent: { model: "" } });
  (await w.send()).ok({ outcome: "completed", text: "x", requestedModel: "m9" });
  await w.done;
  assert.equal(w.answer()?.modelProvenance?.requestedModel, "m9");
});

test("a change to another agent is said in the project of the turn", async () => {
  const w = await turn();
  const sent = await w.send();
  data().openProject("B");
  sent.ok({ outcome: "completed", fallbackNotice: { from: "a", to: "b" } });
  await w.done;
  const notice = text("center.autoFallbackNotice", { from: "a", to: "b" });
  assert.deepEqual(useBanners.getState().notice, { projectId: "A", text: notice });
});

test("a turn takes away the alert of its own chat only", async () => {
  setAlert("old");
  await turn();
  assert.equal(useBanners.getState().alert, null);
  setAlert("old");
  app().setActiveThreadId("A", "other");
  await turn();
  assert.equal(useBanners.getState().alert?.text, "old");
  app().setActiveThreadId("A", CHAT);
  data().openProject("B");
  setAlert("of B");
  const host = fakeHost();
  const window = { ...chatsOf(host), t: text, loadModels: () => {} };
  const refresh = { refreshResults: async () => {}, refreshInbox: async () => {} };
  void host.dispatch(command => runTurn(command, CHAT, agent, request, { ...window, ...refresh }), { project: "A" });
  assert.equal(useBanners.getState().alert?.text, "of B");
});

test("the agent is asked for a plan first only in research, and only if the user has agreed to that", async () => {
  for (const [mode, agreePlanFirst, mutating] of [
    ["research", true, true],
    ["research", false, undefined],
    ["plan", true, undefined],
  ] as const) {
    openTwoProjects();
    const w = await turn({ request: { mode, agreePlanFirst } });
    assert.equal((await w.send()).params.mutating, mutating);
  }
});

test("a message without a text does nothing", async () => {
  const w = await turn({ request: { text: " \n" } });
  await w.done;
  assert.deepEqual([w.sent, itemsOf("A", CHAT), w.shown], [[], [], []]);
});

test("the running turn of another chat stays", async () => {
  const w = await turn();
  w.registry.setActiveTurn(runningTurn("A", "other", { turnId: "o" }));
  (await w.send()).ok({ outcome: "completed" });
  await w.done;
  assert.deepEqual(w.shown.at(-1), ["o"]);
});

test("a chat says once that its new agent does not know the messages above, and not without an answer or for the same one", async () => {
  const notices = () => itemsOf("A", CHAT)!.filter(it => it.bodyKey === "center.newAgentBody");
  /** A message to an agent that the host has to start, and its answer. */
  const run = async (origin: string, body: string, effectiveTransport = "acp") => {
    const w = await turn({ session: false });
    const started = await w.next("harness.session.start");
    assert.equal(started.params.threadId, CHAT);
    started.ok({ sessionId: "new", origin, effectiveTransport });
    await settled();
    const saved = w.sent.filter(({ method }) => method === "thread.update").map(({ params }) => params.changed);
    const sent = await w.next("harness.turn.send");
    sent.ok({ turnId: sent.params.turnId, outcome: body ? "completed" : "failed", text: body });
    await settled();
    return { turnId: sent.params.turnId as string, saved };
  };

  await run("new", "");
  assert.deepEqual(notices(), [], "there is nothing above that an agent has said");
  await run("new", "T = 2π");
  await run("resumed", "It knows them");
  await run("live", "It knows them");
  assert.deepEqual(notices(), []);

  const { turnId, saved } = await run("new", "");
  assert.deepEqual(saved.at(-1), [`new-agent-${turnId}`]);
  const items = itemsOf("A", CHAT)!;
  const at = items.findIndex(it => it.bodyKey === "center.newAgentBody");
  assert.deepEqual([items[at].titleKey, items[at].turnId], ["center.newAgentTitle", undefined]);
  assert.deepEqual([items[at + 1].kind, items[at + 1].turnId], ["user", turnId], "before the message");
  await run("new", "Anew");
  assert.equal(notices().length, 1, "it says so already");
  await run("live", "Again", "stream-json");
  assert.equal(notices().length, 2, "this agent never knows the turn before");
});
