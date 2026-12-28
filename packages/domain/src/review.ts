import {
  deduplicateScientificChecks,
  bindingId as defaultBindingId,
  ServiceError,
  type BindingState,
  type DecisionHistoryEntry,
  type EventRecord,
  type Receipt,
  type ReviewObjection,
  type WithdrawalReceipt,
} from "../../contracts/src/index.ts";
import type { ProjectState } from "./state.ts";

/** The receipt of a decision or of its withdrawal. */
export function receiptFromEvent(projectId: string, e: EventRecord): Receipt {
  if (e.type === "BindingDecisionWithdrawn") return withdrawalReceiptFromEvent(projectId, e);
  if (e.type !== "Accepted" && e.type !== "Rejected") {
    throw new ServiceError("REQUEST_ID_REUSED", "ID belongs to another operation");
  }
  const bId = typeof e.data.bindingId === "string" && e.data.bindingId ? e.data.bindingId : defaultBindingId;
  return {
    projectId,
    bindingId: bId,
    requestId: e.requestId,
    seq: e.seq,
    eventId: e.eventId,
    actor: e.actor,
    decision: e.type,
    candidate: String(e.data.attempt),
    ...(typeof e.data.reason === "string" ? { reason: e.data.reason } : {}),
    ...(typeof e.ts === "string" && e.ts ? { at: e.ts } : {}),
  };
}

export function withdrawalReceiptFromEvent(projectId: string, e: EventRecord): WithdrawalReceipt {
  const d = e.data;
  if (
    e.type !== "BindingDecisionWithdrawn" ||
    (d.previousDecision !== "Accepted" && d.previousDecision !== "Rejected")
  ) {
    throw new ServiceError("REQUEST_ID_REUSED", "ID belongs to another operation");
  }
  return {
    projectId,
    bindingId: typeof d.bindingId === "string" && d.bindingId ? d.bindingId : defaultBindingId,
    requestId: e.requestId,
    seq: e.seq,
    eventId: e.eventId,
    actor: e.actor,
    decision: "Withdrawn",
    candidate: String(d.attempt),
    reason: String(d.reason),
    previousDecision: d.previousDecision,
    withdrawnEventId: String(d.withdrawnEventId),
    withdrawnSeq: Number(d.withdrawnSeq),
    ...(typeof e.ts === "string" && e.ts ? { at: e.ts } : {}),
  };
}

/**
 * The acceptance that a citation recorded at `seq` relied on. A citation marked as historical keeps it after the
 * acceptance was withdrawn (#110); whether an acceptance is in force is in `binding.decisions`.
 */
export function acceptanceBefore(
  binding: BindingState | undefined,
  attemptId: string,
  seq: number,
): DecisionHistoryEntry | undefined {
  return binding?.decisionHistory.findLast(h => h.candidate === attemptId && h.decision === "Accepted" && h.seq < seq);
}

/**
 * FUN-02 (#79): receipts restored from a projection snapshot written before `Receipt.at` existed have no time. Fill it
 * from the journal event the receipt points at (same seq and eventId), so the projection does not depend on whether a
 * snapshot cache was used. Receipts that already have a time, or whose event has none, are left as they are.
 */
export function backfillReceiptTimes(state: ProjectState): void {
  const fill = (r: Receipt): Receipt => {
    if (!r || r.at) return r;
    const e = state.events[r.seq - 1];
    return e && e.eventId === r.eventId && typeof e.ts === "string" && e.ts ? { ...r, at: e.ts } : r;
  };
  for (const [attempt, r] of state.reviews) state.reviews.set(attempt, fill(r));
  for (const binding of state.bindings.values()) {
    for (const attempt of Object.keys(binding.reviews)) binding.reviews[attempt] = fill(binding.reviews[attempt]);
  }
}

export function combinedChecksForAttempt(state: ProjectState, attemptId: string) {
  const result = state.results.get(attemptId);
  const manifestChecks = (result?.checks ?? []).map(c => ({
    checkId: c.checkId,
    name: c.name,
    engine: "engine" in c && typeof c.engine === "string" && c.engine ? c.engine : "manifest",
    criterion: c.criterion,
    observed: (c.observed ?? "null") as number | string,
    passed: c.passed,
    blocking: "blocking" in c && typeof c.blocking === "boolean" ? c.blocking : true,
  }));
  const recorded = (state.verifications.get(attemptId) ?? []).map(v => ({
    checkId: v.checkId,
    name: v.name,
    engine: v.engine,
    criterion: v.criterion,
    observed: v.observed,
    passed: v.passed,
    blocking: v.blocking,
    sourceDigest: v.sourceDigest,
  }));
  return deduplicateScientificChecks<(typeof manifestChecks)[number]>(manifestChecks, recorded);
}

export function openBlockingObjectionsForAttempt(state: ProjectState, attemptId: string): ReviewObjection[] {
  const out: ReviewObjection[] = [];
  for (const obj of state.objections.values()) {
    if (obj.targetAttempt === attemptId && obj.severity === "blocking" && obj.status === "open") {
      out.push(obj);
    }
  }
  return out;
}

export function evaluateCandidateEligibility(
  state: ProjectState,
  attemptId: string,
  bId?: string,
): {
  eligible: boolean;
  freshness: "current" | "stale" | "unknown";
  reasons: Array<"stale" | "failed_checks" | "checks_incomplete" | "open_blocking_objections" | "rejected_by_review">;
  failedChecks: Array<{ name: string; engine: string; criterion: string; observed: number | string }>;
  openObjections: ReviewObjection[];
} {
  const job = state.jobs.get(attemptId);
  const result = state.results.get(attemptId);
  const resolvedBindingId = bId ?? job?.bindingId ?? defaultBindingId;
  const binding = state.bindings.get(resolvedBindingId);
  const target = binding?.target ?? state.target;

  const freshness: "current" | "stale" | "unknown" =
    !result || !target
      ? "unknown"
      : result.attempt.inputRevision === target && !state.staleReasons.has("attempt:" + attemptId)
        ? "current"
        : "stale";

  const checks = combinedChecksForAttempt(state, attemptId);
  const failedChecks = checks
    .filter(c => c.blocking && !c.passed)
    .map(c => ({ name: c.name, engine: c.engine, criterion: c.criterion, observed: c.observed }));

  const openObjections = openBlockingObjectionsForAttempt(state, attemptId);

  const attemptReviews = [...state.adversarialReviews.values()]
    .filter(r => r.attempt === attemptId && r.bindingId === resolvedBindingId)
    .sort((a, b) => a.seq - b.seq);
  const latestReview = attemptReviews.at(-1);
  const rejectedByReview = latestReview?.verdict === "reject";

  const reasons: Array<
    "stale" | "failed_checks" | "checks_incomplete" | "open_blocking_objections" | "rejected_by_review"
  > = [];
  if (freshness !== "current") reasons.push("stale");
  if (failedChecks.length > 0) reasons.push("failed_checks");
  else if (checks.length === 0) reasons.push("checks_incomplete");
  if (openObjections.length > 0) reasons.push("open_blocking_objections");
  if (rejectedByReview) reasons.push("rejected_by_review");

  return {
    eligible: Boolean(result) && reasons.length === 0,
    freshness,
    reasons,
    failedChecks,
    openObjections,
  };
}
