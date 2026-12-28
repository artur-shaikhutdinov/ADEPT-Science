import { test, mock } from "node:test";
import assert from "node:assert/strict";
import type { ClientOutboxEntry } from "../packages/contracts/src/browser.ts";
import {
  acceptPreview,
  awaitsDecision,
  buildDecisionEntry,
  buildWithdrawalEntry,
  DECISION_HOLD_MS,
  DecisionHold,
  isLegacyReasonlessReject,
  normalizeReason,
  openDecisions,
  reasonProblem,
  SerialReviewSender,
  REVIEW_REASON_MAX,
  type ReviewSummaryLike,
} from "../apps/web/src/lib/reviewDecision.ts";
import { deriveScientificStatuses } from "../apps/web/src/lib/scientificStatus.ts";

// The default binding as the domain summary reports it: R1 published, R2 a pending candidate.
const summary: ReviewSummaryLike = {
  projectId: "p1",
  bindingId: "oscillator.period",
  target: "rev-2",
  accepted: "R1",
  attempts: [
    {
      id: "R1",
      bindingId: "oscillator.period",
      bindingTarget: "rev-2",
      bindingAccepted: "R1",
      primaryValue: 2.0071,
      primaryUnit: "s",
    },
    {
      id: "R2",
      bindingId: "oscillator.period",
      bindingTarget: "rev-2",
      bindingAccepted: "R1",
      primaryValue: 2.0944,
      primaryUnit: "s",
    },
    // A candidate on another binding, where nothing is published yet.
    { id: "M1", bindingId: "metrology.resistance", bindingTarget: "rev-m", bindingAccepted: null, primaryValue: 10 },
  ],
};

test("a candidate whose decision was withdrawn can be decided in the window again (#110)", () => {
  const review = ["pending", "Withdrawn", "Accepted", "Rejected", null, undefined];
  assert.deepEqual(review.map(awaitsDecision), [true, true, false, false, false, false]);
  const attempt = { id: "R2", execution: "complete", freshness: "current", review: "Withdrawn", receipt: null };
  const { decision, canAccept } = deriveScientificStatuses(
    { ...attempt, checks: [{ name: "period", passed: true }] },
    [],
  );
  assert.deepEqual([decision.status, canAccept], ["pending", true]);
});

test("a decision in force can be withdrawn, and a result accepted earlier can be accepted again (#110)", () => {
  const open = (review: string | null, published = false) => openDecisions({ review, published });
  assert.deepEqual(open("pending"), ["Accepted", "Rejected"]);
  assert.deepEqual(open("Withdrawn"), ["Accepted", "Rejected"]);
  assert.deepEqual(open("Rejected"), ["Withdrawn"]);
  assert.deepEqual(open("Accepted", true), ["Withdrawn"]);
  assert.deepEqual(open("Accepted"), ["Accepted"], "a later acceptance replaced this one");
  assert.deepEqual(open(null), [], "there is no result");

  const attempt = { id: "R1", execution: "complete", freshness: "current", checks: [{ name: "period", passed: true }] };
  const derived = (more: object) => deriveScientificStatuses({ ...attempt, ...more }, []);
  assert.equal(derived({ review: "Accepted", published: false }).canAccept, true);
  const published = derived({ review: "Accepted", published: true });
  assert.deepEqual([published.canAccept, published.acceptBlockers], [false, ["already_decided"]]);
  const stale = derived({ review: "Accepted", published: false, freshness: "stale" });
  assert.deepEqual([stale.canAccept, stale.acceptBlockers], [false, ["stale"]]);
  assert.deepEqual(derived({ review: "Rejected" }).acceptBlockers, ["already_decided"]);
});

test("a withdrawal names the decision that it withdraws, and what the user saw (#110)", () => {
  const receipt = { eventId: "event-of-R1" } as never;
  const decided = (more: object): ReviewSummaryLike => ({
    ...summary,
    attempts: summary.attempts.map(a => (a.id === "R1" ? { ...a, ...more } : a)),
  });
  const build = (from: ReviewSummaryLike, reason: string | undefined = " wrong solver ") =>
    buildWithdrawalEntry(from, "R1", reason, "req", new Date(0));
  const accepted = decided({ review: "Accepted", published: true, receipt });
  assert.deepEqual(build(accepted), {
    projectId: "p1",
    bindingId: "oscillator.period",
    candidate: "R1",
    decision: "Withdrawn",
    withdrawnEventId: "event-of-R1",
    expectedAccepted: "R1",
    expectedTarget: "rev-2",
    requestId: "req",
    reason: "wrong solver",
    createdAt: "1970-01-01T00:00:00.000Z",
  });
  assert.ok(build(decided({ review: "Rejected", receipt })));
  assert.equal(build(accepted, "  "), null, "a reason is required");
  assert.equal(build(accepted, "x".repeat(REVIEW_REASON_MAX + 1)), null);
  assert.equal(build(decided({ review: "Accepted", published: false, receipt })), null, "not in force");
  assert.equal(build(decided({ review: "Withdrawn", receipt: null })), null);
});

test("FUN-02: Accept preview names the binding, the value it replaces and the new value [US-070]", () => {
  assert.deepEqual(acceptPreview(summary, "R2"), {
    bindingId: "oscillator.period",
    current: { attemptId: "R1", value: 2.0071, unit: "s" },
    next: { attemptId: "R2", value: 2.0944, unit: "s" },
  });
  assert.deepEqual(acceptPreview(summary, "M1"), {
    bindingId: "metrology.resistance",
    current: null,
    next: { attemptId: "M1", value: 10, unit: "" },
  });
  // A project where the default binding has nothing published yet.
  const fresh = {
    ...summary,
    accepted: null,
    attempts: summary.attempts.map(a => (a.id === "M1" ? a : { ...a, bindingAccepted: null })),
  };
  assert.equal(acceptPreview(fresh, "R2").current, null);
});

test("FUN-02: the preview and the sent entry use the same expectedAccepted", () => {
  for (const candidate of ["R2", "M1"]) {
    const entry = buildDecisionEntry(summary, candidate, "Accepted", "ignored", "req", new Date(0))!;
    const preview = acceptPreview(summary, candidate);
    assert.equal(entry.expectedAccepted, preview.current?.attemptId ?? null);
    assert.equal(entry.bindingId, preview.bindingId);
    assert.equal(entry.reason, undefined, "Accepted never carries a reason");
  }
  assert.deepEqual(buildDecisionEntry(summary, "M1", "Accepted", undefined, "req-m", new Date(0)), {
    projectId: "p1",
    bindingId: "metrology.resistance",
    expectedAccepted: null,
    expectedTarget: "rev-m",
    candidate: "M1",
    decision: "Accepted",
    requestId: "req-m",
    createdAt: "1970-01-01T00:00:00.000Z",
  });
});

test("FUN-02: a rejection needs a reason that is non-empty after trimming, with no minimum length", () => {
  for (const raw of [undefined, null, "", "   ", "\n\t"]) {
    assert.equal(normalizeReason(raw), null);
    assert.equal(reasonProblem(raw), "empty");
    assert.equal(buildDecisionEntry(summary, "R2", "Rejected", raw ?? undefined, "req", new Date(0)), null);
  }
  const tooLong = "x".repeat(REVIEW_REASON_MAX + 1);
  assert.equal(reasonProblem(tooLong), "tooLong");
  assert.equal(normalizeReason(tooLong), null);
  for (const raw of ["OOM", "NaN", "  unit error  ", "x".repeat(REVIEW_REASON_MAX)]) {
    assert.equal(reasonProblem(raw), null);
    assert.equal(normalizeReason(raw), raw.trim());
  }
  const entry = buildDecisionEntry(summary, "R2", "Rejected", "  unit error ", "req-r", new Date(0))!;
  assert.equal(entry.reason, "unit error");
  assert.equal(entry.expectedAccepted, "R1");
  assert.equal(entry.expectedTarget, "rev-2");
});

test("FUN-02: only a reason-less Rejected outbox entry counts as legacy", () => {
  const base = buildDecisionEntry(summary, "R2", "Accepted", undefined, "req", new Date(0))!;
  assert.equal(isLegacyReasonlessReject(base), false);
  assert.equal(isLegacyReasonlessReject({ ...base, decision: "Rejected" }), true);
  assert.equal(isLegacyReasonlessReject({ ...base, decision: "Rejected", reason: "  " }), true);
  assert.equal(isLegacyReasonlessReject({ ...base, decision: "Rejected", reason: "units" }), false);
});

function setup() {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const committed: ClientOutboxEntry[] = [];
  const seen: Array<string | null> = [];
  const hold = new DecisionHold(entry => committed.push(entry));
  hold.subscribe(h => seen.push(h ? h.entry.requestId : null));
  const entry = (requestId: string, projectId = "p1") =>
    ({ ...buildDecisionEntry(summary, "R2", "Rejected", "units", requestId, new Date())!, projectId }) as const;
  return { hold, committed, seen, entry };
}

test("FUN-02 hold: nothing is committed during the hold; expiry commits exactly once", t => {
  t.after(() => mock.timers.reset());
  const { hold, committed, seen, entry } = setup();
  assert.equal(hold.hold(entry("a")), true);
  assert.deepEqual(hold.current?.deadline, 1_000 + DECISION_HOLD_MS);
  assert.equal(hold.hold(entry("b")), false, "one held decision at a time");
  mock.timers.tick(DECISION_HOLD_MS - 1);
  assert.equal(committed.length, 0);
  mock.timers.tick(1);
  assert.deepEqual(
    committed.map(e => e.requestId),
    ["a"],
  );
  assert.equal(hold.current, null);
  mock.timers.tick(DECISION_HOLD_MS * 2);
  assert.equal(committed.length, 1);
  assert.deepEqual(seen, ["a", null]);
});

test("FUN-02 hold: Undo drops the decision and nothing is sent, even after the deadline", t => {
  t.after(() => mock.timers.reset());
  const { hold, committed, entry } = setup();
  hold.hold(entry("a"));
  mock.timers.tick(4_000);
  assert.equal(hold.undo()?.requestId, "a");
  assert.equal(hold.undo(), null);
  mock.timers.tick(DECISION_HOLD_MS);
  assert.equal(committed.length, 0);
  // After Undo a new decision can be held again.
  assert.equal(hold.hold(entry("b")), true);
});

test("FUN-02 hold: Send now commits at once and cancels the timer", t => {
  t.after(() => mock.timers.reset());
  const { hold, committed, entry } = setup();
  hold.hold(entry("a"));
  mock.timers.tick(1_000);
  assert.equal(hold.sendNow()?.requestId, "a");
  assert.equal(committed.length, 1);
  mock.timers.tick(DECISION_HOLD_MS);
  assert.equal(committed.length, 1, "the expired timer does not send it a second time");
  assert.equal(hold.sendNow(), null);
});

test("FUN-02 hold: switching project drops the decision; staying in the project keeps it", t => {
  t.after(() => mock.timers.reset());
  const { hold, committed, entry } = setup();
  hold.hold(entry("a", "p1"));
  assert.equal(hold.dropUnlessProject("p1"), null);
  assert.equal(hold.current?.entry.requestId, "a");
  assert.equal(hold.dropUnlessProject("p2")?.requestId, "a");
  mock.timers.tick(DECISION_HOLD_MS);
  assert.equal(committed.length, 0);
});

test("FUN-02 hold: closing the window (dispose) sends nothing", t => {
  t.after(() => mock.timers.reset());
  const { hold, committed, entry } = setup();
  hold.hold(entry("a"));
  hold.dispose();
  mock.timers.tick(DECISION_HOLD_MS);
  assert.equal(committed.length, 0);
  assert.equal(hold.current, null);
});

test("FUN-02 sender: a decision ready while another review is in flight is queued and sent after it, once", async () => {
  const started: string[] = [];
  const gates = new Map<string, PromiseWithResolvers<void>>();
  const sender = new SerialReviewSender(async (entry, isRetry) => {
    started.push(`${entry.requestId}${isRetry ? ":retry" : ""}`);
    const gate = Promise.withResolvers<void>();
    gates.set(entry.requestId, gate);
    await gate.promise;
  });
  const entry = (requestId: string) => buildDecisionEntry(summary, "R2", "Rejected", "units", requestId, new Date(0))!;
  const settle = () => new Promise(resolve => setImmediate(resolve));

  const first = sender.submit(entry("retry-1"), true);
  assert.equal(sender.sending, true);
  // The hold expires (or Send now) while the retry is still in flight: queued, not dropped; a repeat is not doubled.
  await sender.submit(entry("held-2"));
  await sender.submit(entry("held-2"));
  assert.deepEqual(started, ["retry-1:retry"]);
  assert.deepEqual(
    sender.queued.map(e => e.requestId),
    ["held-2"],
  );
  gates.get("retry-1")!.resolve();
  await first;
  await settle();
  assert.deepEqual(started, ["retry-1:retry", "held-2"]);
  assert.equal(sender.queued.length, 0);
  gates.get("held-2")!.resolve();
  await settle();
  assert.equal(sender.sending, false);
});

test("FUN-02 sender: a failed send does not block the queue", async () => {
  const started: string[] = [];
  let fail = true;
  const sender = new SerialReviewSender(async entry => {
    started.push(entry.requestId);
    await new Promise(resolve => setImmediate(resolve));
    if (fail) {
      fail = false;
      throw new Error("transport");
    }
  });
  const entry = (requestId: string) =>
    buildDecisionEntry(summary, "R2", "Accepted", undefined, requestId, new Date(0))!;
  const first = sender.submit(entry("a"));
  void sender.submit(entry("b"));
  await assert.rejects(first, /transport/);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(started, ["a", "b"]);
  assert.equal(sender.sending, false);
});
