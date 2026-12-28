import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { turnCommands, type ComposerState } from "../apps/web/src/lib/turnCommands.ts";
import { useBanners } from "../apps/web/src/store/banners.ts";
import { sessionKeyOf, type TurnAgent } from "../apps/web/src/lib/turns.ts";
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

// What the user does with turns (R4, #64). Every command acts on the chat that was shown at the click.

const CHAT = "chat of A";
const agent: TurnAgent = { profileId: "codex", model: "m1", permissionMode: "supervised" };
/** The text goes out of the draft of the chat that it was sent in. */
const cleared = (threadId = CHAT) => `clear A/${threadId}:  Do it `;
const languages = { agentLang: "en", manuscriptLang: "ru" } as const;

beforeEach(openTwoProjects);

function composer(more: Partial<ComposerState> = {}) {
  const host = fakeHost();
  const { registry, chats, showTurns } = chatsOf(host);
  const calls: string[] = [];
  const commands = turnCommands(
    {
      dispatch: host.dispatch,
      registry,
      chats,
      showTurns,
      t: text,
      loadModels: () => {},
      refreshResults: async () => {},
      refreshInbox: async () => void calls.push("inbox"),
    },
    {
      agent,
      agentName: "Codex",
      prompt: " Do it ",
      clearDraft: (projectId, threadId, sent) => void calls.push(`clear ${projectId}/${threadId}: ${sent}`),
      mode: "plan",
      agreePlanFirst: false,
      ...languages,
      ...more,
    },
  );
  /** The requests so far, without those that save a chat. */
  const requests = async () => {
    await settled();
    return host.sent.filter(r => r.method !== "thread.update");
  };
  return { ...host, registry, chats, calls, commands, requests };
}

test("a message goes to the chat that is shown, is remembered, and empties the composer", async () => {
  app().setActiveThreadId("A", "other");
  const w = composer();
  void w.commands.send();
  data().openProject("B");
  const [started] = await w.requests();
  assert.deepEqual([started.method, started.meta], ["harness.session.start", { projectId: "A" }]);
  assert.deepEqual([itemsOf("A", "other")?.length, itemsOf("A", CHAT)?.length], [2, 0]);
  assert.deepEqual([app().getSlice("A").promptHistory, w.calls], [["Do it"], [cleared("other")]]);
  started.ok({ sessionId: "s" });
  const turn = (await w.requests())[1];
  assert.deepEqual([turn.params.threadId, turn.params.prompt, turn.params.mode], ["other", "Do it", "plan"]);
});

test("without a chat a message gets a new one, and the composer keeps the text until that is there", async () => {
  app().setProjectThreads("A", []);
  const w = composer();
  void w.commands.send();
  const [created] = await w.requests();
  assert.deepEqual([created.method, created.params, w.calls], ["thread.create", { title: "threads.new" }, []]);
  created.ok(chat("new"));
  await settled();
  assert.deepEqual([itemsOf("A", "new")?.length, w.calls], [2, [cleared("null")]]);
});

test("if no chat can be made, the text stays in the composer", async () => {
  app().setProjectThreads("A", []);
  const w = composer();
  const done = w.commands.send();
  (await w.requests())[0].fail(new Error("no"));
  await done;
  assert.deepEqual([w.calls, w.errors], [[], [["no", "A"]]]);
});

test("an empty message does nothing", async () => {
  const w = composer({ prompt: "  " });
  await w.commands.send();
  await w.commands.followUp("queue");
  assert.deepEqual([w.sent, w.calls, app().getSlice("A").promptHistory], [[], [], []]);
});

test("a turn is tried again with its own text and mode, and the draft stays", async () => {
  const w = composer();
  void w.commands.retry({ prompt: "Again", mode: "review" });
  (await w.requests())[0].ok({ sessionId: "s" });
  const { params } = (await w.requests())[1];
  assert.deepEqual([params.prompt, params.mode, w.calls], ["Again", "review", []]);
  assert.deepEqual(app().getSlice("A").promptHistory, []);
});

test("the running turn of the chat is stopped, also if the composer shows another agent", async () => {
  const w = composer({ agent: { ...agent, profileId: "kimi" } });
  w.registry.setSession(sessionKeyOf("A", CHAT, { ...agent, profileId: "kimi" }), "of kimi");
  w.registry.setActiveTurn(runningTurn("A", CHAT, { sessionId: "of codex" }));
  void w.commands.cancel();
  const [{ method, params, meta, fail }] = await w.requests();
  assert.deepEqual([method, params, meta], ["harness.turn.cancel", { sessionId: "of codex" }, { projectId: "A" }]);
  fail(new Error("gone"));
  await settled();
  assert.deepEqual(w.errors, []);
});

test("without a running turn the session of the composer's agent is meant, and without one nothing is sent", async () => {
  const w = composer();
  await w.commands.cancel();
  assert.deepEqual(w.sent, []);
  w.registry.setSession(sessionKeyOf("A", CHAT, agent), "s");
  void w.commands.cancel();
  assert.deepEqual((await w.requests())[0].params, { sessionId: "s" });
  app().setActiveThreadId("A", null);
  await w.commands.cancel();
  data().leaveProject();
  await w.commands.cancel();
  assert.equal(w.sent.length, 1);
});

const waits = () => Object.values(app().followUps);

for (const how of ["queue", "steer"] as const) {
  test(`a message to ${how} goes to the running turn, and leaves the composer when the host has it`, async () => {
    const w = composer();
    await w.commands.followUp(how);
    assert.deepEqual([w.sent, w.calls], [[], []], "no session");
    w.registry.setActiveTurn(runningTurn("A", CHAT));
    void w.commands.followUp(how);
    void w.commands.followUp(how);
    void w.commands.send();
    const all = await w.requests();
    assert.equal(all.length, 1, "one click counts");
    const [{ method, params, meta, ok }] = all;
    assert.deepEqual([method, meta], [`harness.turn.${how}`, { projectId: "A" }]);
    const message = { sessionId: "s", prompt: "Do it", mode: "plan", ...languages };
    assert.deepEqual(params, { ...message, awaitCompletion: false });
    assert.deepEqual([w.calls, app().getSlice("A").promptHistory, waits()], [[], [], ["sending"]]);
    data().openProject("B");
    ok({ status: "queued" });
    await settled();
    assert.deepEqual([w.calls, app().getSlice("A").promptHistory, waits()], [[cleared()], ["Do it"], []]);
  });

  test(`a message to ${how} that the host refuses stays in the composer, and the window says why`, async () => {
    const w = composer();
    w.registry.setActiveTurn(runningTurn("A", CHAT));
    void w.commands.followUp(how);
    (await w.requests())[0].fail(new Error("no"));
    await settled();
    assert.deepEqual([w.calls, w.errors, waits()], [[], [["no", "A"]], []]);
  });

  test(`a message to ${how} waits for an agent that is still starting, and comes after the first one`, async () => {
    const w = composer();
    void w.commands.send();
    // The composer may show another agent by now.
    w.registry.setSession(sessionKeyOf("A", CHAT, agent), "of another turn");
    w.calls.length = 0;
    void w.commands.followUp(how);
    void w.commands.followUp(how);
    const [started, ...early] = await w.requests();
    assert.deepEqual([early, w.calls, waits()], [[], [], ["starting"]]);
    started.ok({ sessionId: "new" });
    const [, first, second, ...more] = await w.requests();
    assert.deepEqual([first.method, second.method, more], ["harness.turn.send", `harness.turn.${how}`, []]);
    assert.deepEqual([first.params.sessionId, second.params.sessionId], ["new", "new"]);
    second.ok({ status: "queued" });
    await settled();
    assert.deepEqual([w.calls, waits()], [[cleared()], []]);
  });

  test(`a message to ${how} stays in the composer if the agent cannot be started`, async () => {
    const w = composer();
    void w.commands.send();
    w.calls.length = 0;
    void w.commands.followUp(how);
    (await w.requests())[0].fail(new Error("no agent"));
    const all = await w.requests();
    assert.deepEqual([all.length, w.calls, waits()], [1, [], []]);
  });
}

const waiting = (turnId: string, sessionId = "s") => ({ turnId, sessionId, threadId: CHAT, prompt: turnId }) as never;
const queueOf = (projectId: string) =>
  data()
    .of(projectId)
    .queue.map(item => item.turnId);

test("a message is taken out of the queue in its project, also if the user has left that meanwhile", async () => {
  const w = composer();
  useBanners.setState(useBanners.getInitialState(), true);
  data().showQueue("A", "s", [waiting("first"), waiting("second")]);
  void w.commands.unqueue(waiting("first"));
  data().openProject("B");
  data().showQueue("B", "s", [waiting("first")]);
  const [{ method, params, meta, ok }] = await w.requests();
  assert.deepEqual([method, params], ["harness.turn.unqueue", { sessionId: "s", turnId: "first" }]);
  assert.deepEqual(meta, { projectId: "A" });
  ok({ status: "removed" });
  await settled();
  assert.deepEqual([queueOf("B"), useBanners.getState().notice, w.errors], [["first"], null, []]);
});

for (const [status, notice] of [
  ["removed", null],
  ["notQueued", null],
  ["started", { projectId: "A", text: "queue.alreadySent" }],
] as const) {
  test(`a message that the host calls ${status} waits no more${notice ? ", and the window says why it stays" : ""}`, async () => {
    const w = composer();
    useBanners.setState(useBanners.getInitialState(), true);
    data().showQueue("A", "s", [waiting("first"), waiting("second")]);
    void w.commands.unqueue(waiting("first"));
    assert.deepEqual(queueOf("A"), ["first", "second"], "not before the host has said so");
    (await w.requests())[0].ok({ status });
    await settled();
    assert.deepEqual([queueOf("A"), useBanners.getState().notice], [["second"], notice]);
    assert.deepEqual(itemsOf("A", CHAT), []);
  });
}

test("without an answer of the host the message still waits, and the window says why", async () => {
  const w = composer();
  data().showQueue("A", "s", [waiting("first")]);
  void w.commands.unqueue(waiting("first"));
  (await w.requests())[0].fail(new Error("no connection"));
  await settled();
  assert.deepEqual([queueOf("A"), w.errors], [["first"], [["no connection", "A"]]]);
});

test("what waits in one session leaves that of the others", () => {
  data().showQueue("A", "s", [waiting("first")]);
  data().showQueue("A", "other", [waiting("second", "other")]);
  data().showQueue("A", "s", []);
  data().showQueue("closed", "s", [waiting("third")]);
  assert.deepEqual([queueOf("A"), queueOf("closed")], [["second"], []]);
});

const plan = { planId: "p", projectId: "A", threadId: CHAT, sessionId: "s", status: "pending", title: "Steps" };
const withPlan = (more: object = {}) =>
  app().setProjectThreads("A", [chat(CHAT, [{ id: "plan-p", kind: "plan", title: "Steps", plan, ...more }])], CHAT);
const planCard = () => itemsOf("A", CHAT)?.find(it => it.kind === "plan");

test("a plan that is rejected or revised changes its card, also if another project is open by then", async () => {
  withPlan();
  const w = composer();
  const steps = [{ id: "1", description: "First" }];
  void w.commands.revisePlan("p", steps, "Shorter");
  data().openProject("B");
  const [revised] = await w.requests();
  assert.deepEqual([revised.method, revised.meta], ["harness.plan.revise", { projectId: "A" }]);
  assert.deepEqual(revised.params, { planId: "p", steps, summary: "Shorter" });
  revised.ok({ ...plan, title: "New steps", revision: 2 });
  await settled();
  assert.deepEqual([planCard()?.title, planCard()?.plan?.revision, w.calls], ["New steps", 2, ["inbox"]]);
  data().openProject("A");
  void w.commands.rejectPlan("p");
  const rejected = (await w.requests())[1];
  assert.deepEqual([rejected.method, rejected.params], ["harness.plan.reject", { planId: "p" }]);
  rejected.ok({ ...plan, status: "rejected" });
  await settled();
  assert.deepEqual([planCard()?.plan?.status, w.calls], ["rejected", ["inbox", "inbox"]]);
});

test("a plan that no chat of the open project has is left alone", async () => {
  const w = composer();
  await Promise.all([
    w.commands.approvePlan("p"),
    w.commands.rejectPlan("p"),
    w.commands.revisePlan("p", [], undefined),
  ]);
  assert.deepEqual([w.sent, w.errors], [[], []]);
});

for (const [from, approved, retryContext, prompt] of [
  ["its task", { taskPrompt: "The task" }, { prompt: "Asked" }, "The task"],
  ["the message that asked for it", {}, { prompt: "Asked" }, "Asked"],
  ["its title", {}, undefined, "Execute approved plan: Steps"],
] as const) {
  test(`an approved plan runs in its chat with ${from}`, async () => {
    withPlan({ retryContext });
    const w = composer({ prompt: "a draft" });
    void w.commands.approvePlan("p");
    app().setActiveThreadId("A", "other");
    data().openProject("B");
    const answer = async (method: string, result: object) => {
      const request = (await w.requests()).at(-1)!;
      assert.equal(request.method, method);
      request.ok(result);
      return request;
    };
    const { profileId, model, permissionMode } = agent;
    const session = { sessionId: "s", profileId, model, permissionMode, live: true };
    await answer("harness.session.list", { sessions: [session] });
    await answer("harness.plan.approve", {
      ...plan,
      status: "approved",
      approvalScope: { sessionId: "s" },
      ...approved,
    });
    const turn = await answer("harness.turn.send", { outcome: "completed" });
    assert.deepEqual([turn.params.prompt, turn.params.mode, turn.params.threadId], [prompt, "research", CHAT]);
    assert.equal(planCard()?.plan?.status, "executing");
    await answer("harness.plan.list", { plans: [{ ...plan, status: "completed" }] });
    await settled();
    assert.deepEqual([planCard()?.plan?.status, w.calls], ["completed", ["inbox"]]);
  });
}

test("a plan of another agent is refused with a text that says why, and another error with its own", async () => {
  withPlan();
  const w = composer();
  const refused = w.commands.approvePlan("p");
  (await w.requests())[0].ok({ sessions: [] });
  await refused;
  const failed = w.commands.approvePlan("p");
  (await w.requests())[1].fail(new Error("no answer"));
  await failed;
  assert.deepEqual(w.errors, [
    ["plan.sessionConflict", "A"],
    ["no answer", "A"],
  ]);
});

test("clicking Stop while the first session is starting cancels without sending harness.turn.send (#208)", async () => {
  const w = composer();
  const sending = w.commands.send();
  const [startReq] = await w.requests();
  assert.equal(startReq.method, "harness.session.start");
  // User clicks Stop before session.start resolves
  const cancelling = w.commands.cancel();
  startReq.ok({ sessionId: "s-first" });
  await Promise.all([sending, cancelling]);
  const methods = (await w.requests()).map(r => r.method);
  assert.deepEqual(methods, ["harness.session.start"]);
  const answer = itemsOf("A", CHAT)?.find(it => it.kind === "assistant");
  assert.equal(answer?.status, "cancelled");
});

test("clicking Stop after begun resolves sends harness.turn.cancel even if sessionId was initially empty (#208)", async () => {
  const w = composer();
  const { promise: begun, resolve: setBegun } = Promise.withResolvers<string | null>();
  w.registry.setActiveTurn(runningTurn("A", CHAT, { sessionId: "", begun }));
  const cancelling = w.commands.cancel();
  setBegun("s-late");
  const [cancelReq] = await w.requests();
  assert.deepEqual(
    [cancelReq.method, cancelReq.params, cancelReq.meta],
    ["harness.turn.cancel", { sessionId: "s-late" }, { projectId: "A" }],
  );
  cancelReq.ok({ cancelled: true });
  await cancelling;
});
