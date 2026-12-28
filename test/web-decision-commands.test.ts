import assert from "node:assert/strict";
import { beforeEach, mock, test, type TestContext } from "node:test";
import { createDecisionCommands } from "../apps/web/src/lib/decisionCommands.ts";
import { DECISION_HOLD_MS } from "../apps/web/src/lib/reviewDecision.ts";
import { useBanners } from "../apps/web/src/store/banners.ts";
import { setReason, setWithdrawReason, useDecisions } from "../apps/web/src/store/decisions.ts";
import { listOutboxEntries } from "../apps/web/src/store/outbox.ts";
import { ClientRpcError } from "../apps/web/src/transport/client.ts";
import { app, data, fakeHost, openTwoProjects, text } from "./web-command-fixture.ts";

// Decisions about results without React (R4, #64): the hold with Undo, the outbox, objections.

const notice = () => useBanners.getState().notice;
const alert = () => useBanners.getState().alert;
const held = () => useDecisions.getState().held;
const summaryOf = (projectId: string) =>
  ({ projectId, bindingId: "b", target: "t", accepted: "R1", attempts: [{ id: "R1" }, { id: "R2" }] }) as never;

beforeEach(async () => {
  openTwoProjects();
  app().setBusy(false);
  useBanners.setState(useBanners.getInitialState(), true);
  useDecisions.setState(useDecisions.getInitialState(), true);
  data().change("A", { summary: summaryOf("A"), graph: { projectId: "A" } as never });
});

function theWindow(test: TestContext) {
  mock.timers.enable({ apis: ["setTimeout"] });
  test.after(() => mock.timers.reset());
  const host = fakeHost();
  const refreshed: string[] = [];
  const decisions = createDecisionCommands({
    dispatch: host.dispatch,
    client: () => host.client,
    t: text,
    refreshResults: async projectId => void refreshed.push(projectId),
    refreshInbox: async () => void refreshed.push("inbox"),
  });
  test.after(decisions.start());
  return { host, refreshed, decisions };
}
const receipt = { candidate: "R2", decision: "Accepted", actor: "me", seq: 7 };
const receiptText = (decision: string) =>
  text("inspector.receiptLine", {
    candidate: "R2",
    decision: `inspector.status${decision}`.toLowerCase(),
    actor: "me",
    seq: 7,
  });

test("a decision is sent after the hold, with what the user saw", async t => {
  const { host, refreshed, decisions } = theWindow(t);
  assert.equal(decisions.decide("R2", "Accepted", "accept-R2"), true);
  assert.deepEqual([held()?.entry.candidate, useDecisions.getState().returnFocusTo], ["R2", "accept-R2"]);
  assert.equal(decisions.isHolding(), true);
  mock.timers.tick(DECISION_HOLD_MS - 1);
  assert.deepEqual([host.sent.length, app().busy], [0, false]);
  mock.timers.tick(1);
  assert.deepEqual([held(), app().busy], [null, true]);
  const { params, meta, ok } = await host.next("review.submit");
  const { requestId, ...fields } = params;
  assert.deepEqual(fields, {
    bindingId: "b",
    candidate: "R2",
    decision: "Accepted",
    expectedAccepted: "R1",
    expectedTarget: "t",
  });
  assert.deepEqual(meta, { projectId: "A", requestId });
  ok(receipt);
  await until(() => !app().busy);
  assert.equal(notice()?.text, receiptText("Accepted"));
  assert.deepEqual(refreshed, ["A", "inbox"]);
});

/** Waits for what takes several steps, like the outbox. The timers are the test's own. */
async function until(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(done());
}

test("a rejection needs a reason, and takes the one that was typed for this result", async t => {
  const { host, decisions } = theWindow(t);
  setReason("A", "R1", "of another one");
  assert.equal(decisions.decide("R2", "Rejected", "x"), false);
  assert.equal(held(), null);
  setReason("A", "R2", " units ");
  assert.equal(decisions.decide("R2", "Rejected", "x"), true);
  decisions.sendNow();
  const { params, ok } = await host.next("review.submit");
  assert.equal(params.reason, "units");
  ok({ ...receipt, decision: "Rejected" });
  await until(() => !app().busy);
});

test("a reason stays in its project, also for a result with the same ID (#206)", async t => {
  const { host, decisions } = theWindow(t);
  setReason("A", "R2", "typed in A");
  setWithdrawReason("A", "R2", "typed in A too");
  data().openProject("B");
  data().change("B", { summary: summaryOf("B"), graph: { projectId: "B" } as never });
  assert.equal(decisions.decide("R2", "Rejected", "x"), false, "B has no reason yet");
  setReason("B", "R2", "typed in B");
  assert.equal(decisions.decide("R2", "Rejected", "x"), true);
  decisions.sendNow();
  const { params, meta, ok } = await host.next("review.submit");
  assert.deepEqual([params.reason, meta.projectId], ["typed in B", "B"]);
  ok({ ...receipt, decision: "Rejected" });
  await until(() => !app().busy);
  const { reasons, withdrawReasons } = useDecisions.getState();
  assert.deepEqual([reasons.A.R2, withdrawReasons.A.R2, reasons.B.R2], ["typed in A", "typed in A too", ""]);
});

/** R1 is accepted and published, R3 is rejected. */
const decided = (projectId: string) => {
  const by = (eventId: string) => ({ receipt: { eventId } });
  const attempts = [
    { id: "R1", review: "Accepted", published: true, ...by("e1") },
    { id: "R2", review: "pending" },
    { id: "R3", review: "Rejected", ...by("e3") },
  ];
  return { projectId, bindingId: "b", target: "t", accepted: "R1", attempts } as never;
};

test("a withdrawal is sent at once and once, with its own reason (#110)", async t => {
  const { host, refreshed, decisions } = theWindow(t);
  data().change("A", { summary: decided("A") });
  setReason("A", "R1", "of a rejection");
  assert.equal(decisions.withdraw("R1"), false, "it needs a reason");
  setWithdrawReason("A", "R1", " wrong solver ");
  setWithdrawReason("A", "R2", "nothing to withdraw");
  assert.equal(decisions.withdraw("R2"), false);
  assert.equal(decisions.withdraw("R1"), true);
  assert.equal(decisions.withdraw("R1"), false, "it is being sent");
  assert.equal(held(), null, "there is no hold");
  const { params, meta, ok } = await host.next("review.withdraw");
  const { requestId, ...fields } = params;
  assert.deepEqual(fields, {
    bindingId: "b",
    candidate: "R1",
    withdrawnEventId: "e1",
    expectedAccepted: "R1",
    expectedTarget: "t",
    reason: "wrong solver",
  });
  assert.deepEqual(meta, { projectId: "A", requestId });
  ok({ candidate: "R1", decision: "Withdrawn", actor: "me", seq: 8 });
  await until(() => !app().busy);
  assert.equal(host.sent.length, 0);
  assert.equal(notice()?.text, text("inspector.withdrawalLine", { candidate: "R1", actor: "me", seq: 8 }));
  assert.deepEqual(refreshed, ["A", "inbox"]);
  const { reasons, withdrawReasons } = useDecisions.getState();
  assert.deepEqual([reasons.A.R1, withdrawReasons.A.R1], ["", ""], "the next decision starts without a reason");
  assert.equal(withdrawReasons.A.R2, "nothing to withdraw");
});

test("nothing is withdrawn during a hold, or while the results are of the project before (#110)", t => {
  const { host, decisions } = theWindow(t);
  data().change("A", { summary: decided("A") });
  setWithdrawReason("A", "R3", "right file");
  decisions.decide("R2", "Accepted", "x");
  assert.equal(decisions.withdraw("R3"), false);
  decisions.undo();
  data().openProject("B");
  assert.equal(decisions.withdraw("R3"), false);
  data().change("B", { summary: decided("B") });
  assert.equal(decisions.withdraw("R3"), false, "the graph is still of A");
  assert.deepEqual([host.sent.length, app().busy], [0, false]);
});

test("a withdrawal whose answer was lost is asked for, in its project (#110)", async t => {
  const { host, decisions } = theWindow(t);
  data().change("A", { summary: decided("A") });
  setWithdrawReason("A", "R3", "right file");
  decisions.withdraw("R3");
  const sent = await host.next("review.withdraw");
  data().openProject("B");
  sent.fail(new Error("gone"));
  await until(() => !app().busy);
  const { requestId } = sent.params;
  const refresh = decisions.refreshOutbox("A");
  for (const { requestId: other } of await listOutboxEntries("A")) {
    const { meta, ok } = await host.next("journal.receipt");
    assert.equal(meta.projectId, "A");
    ok(other === requestId ? { candidate: "R3", decision: "Withdrawn", actor: "me", seq: 9 } : null);
  }
  await refresh;
  assert.deepEqual(notice(), {
    projectId: "A",
    text: text("inspector.withdrawalLine", { candidate: "R3", actor: "me", seq: 9 }),
  });
  assert.ok(!(await listOutboxEntries("A")).some(e => e.requestId === requestId));
});

test("Undo sends nothing", t => {
  const { host, decisions } = theWindow(t);
  decisions.decide("R2", "Accepted", "x");
  assert.equal(decisions.decide("R1", "Accepted", "x"), false, "one at a time");
  decisions.undo();
  assert.deepEqual([held(), decisions.isHolding()], [null, false]);
  assert.deepEqual(notice(), { projectId: "A", text: text("decision.undone", { candidate: "R2" }) });
  mock.timers.tick(DECISION_HOLD_MS);
  assert.deepEqual([host.sent.length, app().busy], [0, false]);
});

test("a window that is closed during the hold sends nothing", t => {
  const { host, decisions } = theWindow(t);
  const closeWindow = decisions.start();
  decisions.decide("R2", "Accepted", "x");
  closeWindow();
  mock.timers.tick(DECISION_HOLD_MS);
  assert.deepEqual([host.sent.length, app().busy], [0, false]);
});

test("nothing can be decided while a part of the screen is of the project before", t => {
  const { decisions } = theWindow(t);
  data().openProject("B");
  assert.equal(decisions.decide("R2", "Accepted", "x"), false);
  data().change("B", { summary: summaryOf("B") });
  assert.equal(decisions.decide("R2", "Accepted", "x"), false, "the graph is still of A");
  data().change("B", { graph: { projectId: "B" } as never });
  assert.equal(decisions.decide("R2", "Accepted", "x"), true);
  assert.equal(held()?.entry.projectId, "B");
});

test("a switch of the project drops the decision, a load of the same one does not", t => {
  const { host, decisions } = theWindow(t);
  decisions.decide("R2", "Accepted", "x");
  decisions.dropForSwitch("A");
  decisions.dropForClosed("B");
  assert.ok(held());
  decisions.dropForSwitch("B");
  assert.deepEqual(
    [held(), notice()],
    [null, { projectId: null, text: text("decision.droppedOnSwitch", { candidate: "R2" }) }],
  );

  decisions.decide("R2", "Accepted", "x");
  decisions.dropForSwitch(null);
  assert.equal(held(), null);

  decisions.decide("R2", "Accepted", "x");
  decisions.dropForClosed("A");
  assert.equal(held(), null);
  assert.deepEqual(notice(), { projectId: null, text: text("decision.droppedNotActive", { candidate: "R2" }) });
  mock.timers.tick(DECISION_HOLD_MS);
  assert.equal(host.sent.length, 0);
});

test("a hold that ends in another project is not sent, whatever has forgotten to drop it", t => {
  const { host, decisions } = theWindow(t);
  decisions.decide("R2", "Accepted", "x");
  data().openProject("B");
  mock.timers.tick(DECISION_HOLD_MS);
  assert.deepEqual([host.sent.length, app().busy], [0, false]);
  assert.equal(notice()?.text, text("decision.droppedNotActive", { candidate: "R2" }));
});

test("a decision that has begun goes on in its project, and says there what became of it", async t => {
  const { host, refreshed, decisions } = theWindow(t);
  decisions.decide("R2", "Accepted", "x");
  decisions.sendNow();
  const { meta, fail } = await host.next("review.submit");
  data().openProject("B");
  assert.equal(meta.projectId, "A");
  const review = { ...receipt, decision: "Rejected" };
  fail(new ClientRpcError({ version: 1, code: "REVIEW_CONFLICT", message: "too late", details: { review } } as never));
  await until(() => !app().busy);
  const conflict = {
    projectId: "A",
    text: `decision.notRecorded (REVIEW_CONFLICT · too late) · ${receiptText("Rejected")}`,
  };
  assert.deepEqual([alert(), useBanners.getState().waiting], [null, [conflict]]);
  assert.deepEqual(refreshed, []);
});

test("while a decision is being sent, the outbox is not asked about it", async t => {
  const { host, decisions } = theWindow(t);
  decisions.decide("R2", "Accepted", "x");
  decisions.sendNow();
  const submit = await host.next("review.submit");
  const { requestId } = submit.params;
  await decisions.refreshOutbox("A");
  assert.deepEqual([host.sent.length, data().of("A").outbox.length], [0, 1]);
  submit.fail(new Error("gone"));
  await until(() => !app().busy);
  assert.equal(alert()?.text, text("notice.reviewStatusCheck", { message: "gone" }));

  const refresh = decisions.refreshOutbox("A");
  for (const { requestId: other } of await listOutboxEntries("A")) {
    const { params, meta, ok } = await host.next("journal.receipt");
    assert.deepEqual([params.requestId, meta.projectId], [other, "A"]);
    ok(other === requestId ? receipt : null);
  }
  await refresh;
  assert.deepEqual([alert(), notice()?.text], [null, receiptText("Accepted")]);
  assert.equal(
    data()
      .of("A")
      .outbox.some(e => e.requestId === requestId),
    false,
  );
});

test("a retry waits for the decision that is being sent", async t => {
  const { host, decisions } = theWindow(t);
  decisions.decide("R2", "Accepted", "x");
  decisions.sendNow();
  const first = await host.next("review.submit");
  decisions.retry({ ...(await listOutboxEntries("A"))[0], requestId: "again" });
  assert.equal(host.sent.length, 0);
  data().openProject("B");
  first.ok(receipt);
  await until(() => host.sent.length > 0);
  const second = await host.next("review.submit");
  assert.deepEqual([second.params.requestId, second.meta.projectId], ["again", "A"]);
  const saved = await listOutboxEntries("A");
  assert.ok(!saved.some(e => e.requestId === "again"), "a retry is in the outbox already");
  second.ok(receipt);
  await until(() => !app().busy);
});

test("an objection is decided only in the project that shows it", async t => {
  const { host, refreshed, decisions } = theWindow(t);
  await decisions.decideObjection("B", "rev", "o1", "waived", "why");
  assert.deepEqual([host.sent.length, refreshed], [0, []]);
  const done = decisions.decideObjection("A", "rev", "o1", "addressed", " why ", "R2");
  data().openProject("B");
  const { params, meta, ok } = await host.next("review.objection.decide");
  assert.deepEqual(params, {
    reviewId: "rev",
    objectionId: "o1",
    status: "addressed",
    reason: "why",
    resolvedByAttempt: "R2",
  });
  assert.equal(meta.projectId, "A");
  ok({});
  await done;
  assert.deepEqual(refreshed, ["A", "inbox"]);
});
