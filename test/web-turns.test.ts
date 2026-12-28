import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { ThreadSessionRegistry } from "../apps/web/src/lib/sessionRegistry.ts";
import { approvePlan, PlanSessionConflict, sendTurn, sessionKeyOf, type TurnAgent } from "../apps/web/src/lib/turns.ts";
import { app, chat, data, fakeHost, openTwoProjects, settled } from "./web-command-fixture.ts";

// Turns and approved plans (R4, #64): they stay in their own chat, with their own agent, whatever the user opens.

const CHAT = "chat of A";
const agent: TurnAgent = { profileId: "codex", model: "m1", permissionMode: "supervised" };
const source = { sessionId: "s", profileId: "codex", model: "m1", permissionMode: "supervised", live: true };
const plan = {
  planId: "p",
  projectId: "A",
  threadId: CHAT,
  sessionId: "s",
  status: "pending",
  revision: 2,
  planDigest: "digest",
};
const approvedFor = (sessionId: string) => ({
  ...plan,
  status: "approved",
  taskId: "task of the plan",
  taskPrompt: "Do it",
  approvalScope: { sessionId },
});
const message = { turnId: "t", taskId: "task", prompt: "Do it", mode: "research", agentLang: "en" } as const;
const turnIn = (threadId: string) => ({ projectId: "A", threadId, turnId: "u" }) as never;

beforeEach(() => {
  openTwoProjects();
  app().setProjectThreads("A", [chat(CHAT, [{ id: "plan-p", plan }]), chat("other")], CHAT);
});

/** The user clicks Approve in project A. The turn is sent as the window does it. */
function approve(more: { plan?: object; agent?: object; busy?: boolean } = {}) {
  const host = fakeHost();
  const registry = new ThreadSessionRegistry();
  if (more.busy) registry.setActiveTurn(turnIn(CHAT));
  const shown: (string | undefined)[] = [];
  const changes: object[] = [];
  const errors: unknown[] = [];
  const began: string[] = [];
  const click = () =>
    host.dispatch(
      command =>
        approvePlan(command, registry, { ...plan, ...more.plan } as never, { ...agent, ...more.agent } as TurnAgent, {
          show: change => {
            shown.push(change.status);
            changes.push(change);
          },
          run: async approved => {
            await sendTurn(command, registry, CHAT, agent, message, sessionId => void began.push(sessionId), approved);
          },
        }),
      { error: err => (errors.push(err), null) },
    );
  const done = click();
  /** Nothing ran. The card shows these statuses, or none if it has stayed as it was. */
  const refused = async (...statuses: string[]) => {
    await settled();
    // After the approval the card shows the plan as the host has it.
    if (statuses.length) (await host.next("harness.plan.list")).ok({ plans: [approvedFor("s")] });
    await settled();
    assert.deepEqual(host.sent, []);
    await done;
    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof PlanSessionConflict);
    assert.deepEqual([shown, began, host.sent], [statuses, [], []]);
  };
  return { ...host, registry, shown, changes, errors, began, click, done, refused };
}

/** Where the user can go while the approval is on its way. */
const elsewhere = {
  "another project": () => data().openProject("B"),
  "another chat": () => app().setActiveThreadId("A", "other"),
};
for (const [place, go] of Object.entries(elsewhere)) {
  for (const when of ["before the plan is approved", "while it is being approved"]) {
    test(`an approved plan runs in its own chat if the user goes to ${place} ${when}`, async () => {
      const w = approve();
      const listed = await w.next("harness.session.list");
      if (when.startsWith("before")) go();
      listed.ok({ sessions: [{ ...source, sessionId: "of another chat" }, source] });
      const asked = await w.next("harness.plan.approve");
      go();
      const expected = { planId: "p", sessionId: "s", expectedRevision: 2, expectedDigest: "digest" };
      assert.deepEqual([asked.params, asked.meta], [expected, { projectId: "A" }]);
      asked.ok(approvedFor("s"));
      const turn = await w.next("harness.turn.send");
      assert.deepEqual([w.shown, w.began], [["executing"], ["s"]]);
      assert.deepEqual(turn.meta, { projectId: "A" });
      assert.deepEqual(turn.params, {
        ...message,
        sessionId: "s",
        threadId: CHAT,
        taskId: "task of the plan",
        mutating: true,
        approvedPlanId: "p",
        approvedPlanRevision: 2,
        approvedPlanDigest: "digest",
        pinnedModel: "m1",
        awaitCompletion: true,
      });
      assert.equal(w.registry.getSession(sessionKeyOf("A", CHAT, agent)), "s");
      turn.ok({ outcome: "completed" });
      const plans = await w.next("harness.plan.list");
      assert.deepEqual(plans.meta, { projectId: "A" });
      plans.ok({
        plans: [
          { planId: "q", status: "pending" },
          { ...plan, status: "completed" },
        ],
      });
      await w.done;
      assert.deepEqual([w.shown, w.errors], [["executing", "completed"], []]);
    });
  }
}

test("a plan whose session has ended gets a new one with its own agent", async () => {
  const w = approve();
  (await w.next("harness.session.list")).ok({ sessions: [{ ...source, live: false }] });
  const started = await w.next("harness.session.start");
  data().openProject("B");
  assert.deepEqual(started.params, { ...agent, threadId: CHAT, allowUnverifiedAuth: true });
  assert.deepEqual(started.meta, { projectId: "A" });
  started.ok({ sessionId: "new" });
  const asked = await w.next("harness.plan.approve");
  assert.equal(asked.params.sessionId, "new");
  asked.ok(approvedFor("new"));
  assert.equal((await w.next("harness.turn.send")).params.sessionId, "new");
});

test("a plan is not approved with another agent, model or permission mode than its own, or while its session is busy", async () => {
  for (const other of [{ profileId: "kimi" }, { model: "" }, { permissionMode: "full" }]) {
    const w = approve({ agent: other });
    (await w.next("harness.session.list")).ok({ sessions: [source] });
    await w.refused();
  }
  for (const sessions of [[], [{ ...source, activeTurnId: "u" }]]) {
    const w = approve();
    (await w.next("harness.session.list")).ok({ sessions });
    await w.refused();
  }
});

test("a plan that is not one of its chat and project is not approved", async () => {
  for (const wrong of [{ threadId: "other" }, { threadId: undefined }, { projectId: "B" }, { planId: "q" }])
    await approve({ plan: wrong }).refused();
});

test("a plan is refused if its chat has an active turn at the click, before the approval or after it", async () => {
  await approve({ busy: true }).refused();

  const soon = approve();
  soon.registry.setActiveTurn(turnIn(CHAT));
  (await soon.next("harness.session.list")).ok({ sessions: [source] });
  await soon.refused();

  const later = approve();
  (await later.next("harness.session.list")).ok({ sessions: [source] });
  const asked = await later.next("harness.plan.approve");
  data().openProject("B");
  later.registry.setActiveTurn(turnIn(CHAT));
  asked.ok(approvedFor("s"));
  await later.refused("approved");
});

test("a turn in another chat is no reason to refuse a plan", async () => {
  const w = approve();
  w.registry.setActiveTurn(turnIn("other"));
  (await w.next("harness.session.list")).ok({ sessions: [source] });
  (await w.next("harness.plan.approve")).ok(approvedFor("s"));
  assert.equal((await w.next("harness.turn.send")).params.threadId, CHAT);
});

test("a plan does not run in a chat that was archived meanwhile, or in a session it was not approved for", async () => {
  const archived = approve();
  (await archived.next("harness.session.list")).ok({ sessions: [source] });
  const asked = await archived.next("harness.plan.approve");
  app().setProjectThreads("A", [chat("other")]);
  asked.ok(approvedFor("s"));
  await archived.refused("approved");

  openTwoProjects();
  app().setProjectThreads("A", [chat(CHAT, [{ id: "plan-p", plan }])], CHAT);
  const wrong = approve();
  (await wrong.next("harness.session.list")).ok({ sessions: [source] });
  (await wrong.next("harness.plan.approve")).ok(approvedFor("x"));
  await wrong.refused("approved");
});

test("a second click while a plan is being approved or runs does nothing, and after a refusal it counts again", async () => {
  const w = approve();
  const listed = await w.next("harness.session.list");
  await w.click();
  assert.deepEqual([w.sent, w.shown], [[], []]);
  listed.fail(new Error("no connection"));
  await w.done;
  assert.deepEqual(w.shown, []);
  void w.click();
  await w.next("harness.session.list");
});

test("a plan that was not approved keeps its card, and a second click with the right model runs it", async () => {
  const w = approve();
  (await w.next("harness.session.list")).ok({ sessions: [{ ...source, model: "m2" }] });
  data().openProject("B");
  await w.refused();
  data().openProject("A");
  void w.click();
  (await w.next("harness.session.list")).ok({ sessions: [source] });
  (await w.next("harness.plan.approve")).ok(approvedFor("s"));
  assert.equal((await w.next("harness.turn.send")).params.approvedPlanId, "p");
  assert.deepEqual(w.shown, ["executing"]);
});

test("a plan keeps its card if its agent does not start", async () => {
  const w = approve();
  (await w.next("harness.session.list")).ok({ sessions: [{ ...source, live: false }] });
  const failed = new Error("not signed in");
  (await w.next("harness.session.start")).fail(failed);
  await w.done;
  assert.deepEqual([w.shown, w.errors, w.sent], [[], [failed], []]);
});

test("if the approval fails, the card shows what the host has, and stays as it is if the host does not answer", async () => {
  const other = { ...approvedFor("s"), planId: "q" };
  const revised = { ...plan, revision: 3, planDigest: "new" };
  const cases: [what: string, plans: object[] | null, shown: object[]][] = [
    ["it still waits", [other, plan], [plan]],
    ["it was changed", [other, revised], [revised]],
    ["it was rejected", [{ ...plan, status: "rejected" }], [{ ...plan, status: "rejected" }]],
    ["it is approved, but does not run", [approvedFor("s")], [approvedFor("s")]],
    ["the host does not know it", [other], [{ status: "aborted" }]],
    ["no answer", null, []],
  ];
  for (const [what, plans, shown] of cases) {
    openTwoProjects();
    app().setProjectThreads("A", [chat(CHAT, [{ id: "plan-p", plan }])], CHAT);
    const w = approve();
    (await w.next("harness.session.list")).ok({ sessions: [source] });
    const asked = await w.next("harness.plan.approve");
    data().openProject("B");
    const failed = new Error("the approval has failed");
    asked.fail(failed);
    const listed = await w.next("harness.plan.list");
    assert.deepEqual(listed.meta, { projectId: "A" }, what);
    if (plans) listed.ok({ plans });
    else listed.fail(new Error("no connection"));
    await settled();
    assert.deepEqual([w.changes, w.errors, w.began, w.sent], [shown, [failed], [], []], what);
    data().openProject("A");
    void w.click();
    await w.next("harness.session.list");
  }
});

test("a plan whose turn is refused is still approved on its card, and a second click runs it", async () => {
  const w = approve();
  (await w.next("harness.session.list")).ok({ sessions: [source] });
  (await w.next("harness.plan.approve")).ok(approvedFor("s"));
  const turn = await w.next("harness.turn.send");
  data().openProject("B");
  turn.fail(new Error("the host has refused it"));
  (await w.next("harness.plan.list")).ok({ plans: [approvedFor("s")] });
  await w.done;
  assert.deepEqual([w.shown, w.errors.length, w.sent], [["executing", "approved"], 1, []]);
  data().openProject("A");
  void w.click();
  (await w.next("harness.session.list")).ok({ sessions: [source] });
  (await w.next("harness.plan.approve")).ok(approvedFor("s"));
  assert.equal((await w.next("harness.turn.send")).params.approvedPlanId, "p");
});

test("a session that was started for a plan is closed if the plan does not run, and one that was there stays", async () => {
  /** Up to the point where the agent has started. */
  const started = async (origin = "new") => {
    openTwoProjects();
    app().setProjectThreads("A", [chat(CHAT, [{ id: "plan-p", plan }]), chat("other")], CHAT);
    const w = approve();
    (await w.next("harness.session.list")).ok({ sessions: [{ ...source, live: false }] });
    const session = await w.next("harness.session.start");
    return { w, answer: () => session.ok({ sessionId: "new", origin }) };
  };
  const closed = async ({ next, done, sent }: Awaited<ReturnType<typeof started>>["w"], ok = true) => {
    const { params, meta, ...close } = await next("harness.session.close");
    assert.deepEqual([params, meta], [{ sessionId: "new" }, { projectId: "A" }]);
    if (ok) close.ok({ closed: true });
    else close.fail(new Error("no connection"));
    await done;
    assert.deepEqual(sent, []);
  };

  const busy = await started();
  busy.w.registry.setActiveTurn(turnIn(CHAT));
  busy.answer();
  await closed(busy.w);
  assert.ok(busy.w.errors[0] instanceof PlanSessionConflict);

  const refused = await started();
  refused.answer();
  const failed = new Error("the approval has failed");
  (await refused.w.next("harness.plan.approve")).fail(failed);
  (await refused.w.next("harness.plan.list")).ok({ plans: [plan] });
  await closed(refused.w, false);
  assert.deepEqual(refused.w.errors, [failed], "the user gets the reason, not that the session is still there");

  const archived = await started();
  archived.answer();
  const asked = await archived.w.next("harness.plan.approve");
  app().setProjectThreads("A", [chat("other")]);
  asked.ok(approvedFor("new"));
  (await archived.w.next("harness.plan.list")).ok({ plans: [approvedFor("new")] });
  await closed(archived.w);

  // The host had one for this chat already.
  const taken = await started("live");
  taken.answer();
  (await taken.w.next("harness.plan.approve")).fail(failed);
  (await taken.w.next("harness.plan.list")).ok({ plans: [plan] });
  await taken.w.done;
  assert.deepEqual([taken.w.errors, taken.w.sent], [[failed], []]);
});

test("a message goes to the session that the chat has with this agent, in the mode that the host reports", async () => {
  const { dispatch, next, sent } = fakeHost();
  const registry = new ThreadSessionRegistry();
  const began: string[] = [];
  const say = (threadId: string, by = agent) =>
    dispatch(command => sendTurn(command, registry, threadId, by, message, s => void began.push(s)));
  const first = say(CHAT);
  data().openProject("B");
  const started = await next("harness.session.start");
  assert.deepEqual(
    [started.params, started.meta],
    [{ ...agent, threadId: CHAT, allowUnverifiedAuth: true }, { projectId: "A" }],
  );
  started.ok({ sessionId: "s" });
  const turn = await next("harness.turn.send");
  const { params, meta } = turn;
  assert.deepEqual(params, { ...message, sessionId: "s", threadId: CHAT, pinnedModel: "m1", awaitCompletion: true });
  assert.deepEqual([meta, began], [{ projectId: "A" }, ["s"]]);
  turn.ok({ outcome: "completed" });
  assert.deepEqual(await first, { outcome: "completed" });

  data().openProject("A");
  void say(CHAT);
  (await next("harness.session.list")).ok({ sessions: [source] });
  assert.equal((await next("harness.turn.send")).params.sessionId, "s", "the same session again");

  // The host has lowered the session of an agent with more rights, so it is not the one for them any more.
  const auto: TurnAgent = { ...agent, model: "", permissionMode: "auto-edit" as never };
  registry.setSession(sessionKeyOf("A", "other", auto), "lowered");
  void say("other", auto);
  (await next("harness.session.list")).ok({ sessions: [{ sessionId: "lowered", permissionMode: "supervised" }] });
  const other = { ...auto, threadId: "other", model: null, allowUnverifiedAuth: true };
  assert.deepEqual((await next("harness.session.start")).params, other);
  await settled();
  assert.deepEqual(sent, []);
});
