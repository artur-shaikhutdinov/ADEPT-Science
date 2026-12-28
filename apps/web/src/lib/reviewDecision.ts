import {
  isRejectionReason,
  REVIEW_REASON_MAX,
  type ClientOutboxEntry,
  type Decision,
  type DecisionOutboxEntry,
  type DecisionStatus,
  type Receipt,
  type WithdrawalOutboxEntry,
} from "../../../../packages/contracts/src/browser.ts";

/**
 * FUN-02 (#79): Accept and Reject are permanent journal events, so a decision goes through three steps on the client:
 *   1. a confirm step: Reject needs a reason, Accept shows the binding and the value it replaces;
 *   2. a 10 s hold in memory, with Undo and Send now; nothing is written to the outbox or sent during the hold;
 *   3. the existing outbox path (outbox write, `review.submit`, receipt) once the hold ends.
 * Undo only works before anything is sent. After that a decision can only be withdrawn (#110), which is an event of its own:
 * it needs a reason, and is sent as soon as it is confirmed.
 */
export const DECISION_HOLD_MS = 10_000;
export { REVIEW_REASON_MAX };

type AttemptLike = {
  id: string;
  bindingId?: string;
  bindingTarget?: string;
  bindingAccepted?: string | null;
  primaryValue?: number | null;
  primaryUnit?: string | null;
  review?: string | null;
  published?: boolean;
  receipt?: Receipt | null;
};

export type ReviewSummaryLike = {
  projectId: string;
  bindingId: string;
  target: string;
  accepted: string | null;
  attempts: AttemptLike[];
};

/** Whether a candidate can be decided: it never was, or its decision was withdrawn (#110). */
export function awaitsDecision(review: string | null | undefined): boolean {
  return review === "pending" || review === "Withdrawn";
}

/**
 * What the user can do about a result as it stands (#110). An acceptance that a later one replaced cannot be withdrawn, since
 * it is not in force, but the result can be accepted again. Whether its checks allow that is another question.
 */
export function openDecisions({ review, published }: Pick<AttemptLike, "review" | "published">): DecisionStatus[] {
  if (awaitsDecision(review)) return ["Accepted", "Rejected"];
  if (review === "Rejected" || (review === "Accepted" && published)) return ["Withdrawn"];
  return review === "Accepted" ? ["Accepted"] : [];
}

/** The trimmed reason if it is a valid rejection reason, otherwise null. */
export function normalizeReason(raw: string | undefined | null): string | null {
  const reason = (raw ?? "").trim();
  return isRejectionReason(reason) ? reason : null;
}

/** Why a typed reason cannot be sent yet, or null if it can. */
export function reasonProblem(raw: string | undefined | null): "empty" | "tooLong" | null {
  const reason = (raw ?? "").trim();
  if (!reason) return "empty";
  if (reason.length > REVIEW_REASON_MAX) return "tooLong";
  return null;
}

/** The binding and its published value that a decision on `candidate` is checked against (`expectedAccepted`/`expectedTarget`). */
function expectations(summary: ReviewSummaryLike, attempt: AttemptLike | undefined) {
  return {
    bindingId: attempt?.bindingId ?? summary.bindingId,
    expectedAccepted: attempt?.bindingTarget ? (attempt.bindingAccepted ?? null) : summary.accepted,
    expectedTarget: attempt?.bindingTarget ?? summary.target,
  };
}

export type ValuePreview = { attemptId: string; value: number | null; unit: string };

export type AcceptPreview = {
  bindingId: string;
  /** What is published on the binding now and will be replaced; null if nothing is published yet. */
  current: ValuePreview | null;
  next: ValuePreview;
};

function valueOf(summary: ReviewSummaryLike, attemptId: string): ValuePreview {
  const a = summary.attempts.find(row => row.id === attemptId);
  return { attemptId, value: typeof a?.primaryValue === "number" ? a.primaryValue : null, unit: a?.primaryUnit ?? "" };
}

/**
 * What Accept on `candidate` will change. It is computed from the same `expectedAccepted` that is sent, so if the
 * binding moves on before the decision is committed, the host refuses it with REVIEW_CONFLICT.
 */
export function acceptPreview(summary: ReviewSummaryLike, candidate: string): AcceptPreview {
  const attempt = summary.attempts.find(row => row.id === candidate);
  const { bindingId, expectedAccepted } = expectations(summary, attempt);
  return {
    bindingId,
    current: expectedAccepted ? valueOf(summary, expectedAccepted) : null,
    next: valueOf(summary, candidate),
  };
}

/**
 * The outbox entry for a confirmed decision, or null if it cannot be sent (a Reject without a valid reason).
 * `expectedAccepted` and `expectedTarget` are captured now, at confirm time.
 */
export function buildDecisionEntry(
  summary: ReviewSummaryLike,
  candidate: string,
  decision: Decision,
  rawReason: string | undefined,
  requestId: string,
  now: Date,
): DecisionOutboxEntry | null {
  const reason = decision === "Rejected" ? normalizeReason(rawReason) : null;
  if (decision === "Rejected" && !reason) return null;
  const attempt = summary.attempts.find(row => row.id === candidate);
  return {
    projectId: summary.projectId,
    ...expectations(summary, attempt),
    candidate,
    decision,
    requestId,
    ...(reason ? { reason } : {}),
    createdAt: now.toISOString(),
  };
}

/** The outbox entry that withdraws the decision in force on `candidate`, or null if there is none or the reason is missing. */
export function buildWithdrawalEntry(
  summary: ReviewSummaryLike,
  candidate: string,
  rawReason: string | undefined,
  requestId: string,
  now: Date,
): WithdrawalOutboxEntry | null {
  const attempt = summary.attempts.find(row => row.id === candidate);
  const reason = normalizeReason(rawReason);
  if (!reason || !attempt?.receipt || !openDecisions(attempt).includes("Withdrawn")) return null;
  return {
    projectId: summary.projectId,
    ...expectations(summary, attempt),
    candidate,
    decision: "Withdrawn",
    withdrawnEventId: attempt.receipt.eventId,
    requestId,
    reason,
    createdAt: now.toISOString(),
  };
}

/** An outbox entry written before FUN-02: a Reject with no reason, which the host now refuses. */
export function isLegacyReasonlessReject(entry: ClientOutboxEntry): boolean {
  return entry.decision === "Rejected" && !isRejectionReason(entry.reason);
}

export type HeldDecision = { entry: DecisionOutboxEntry; heldAt: number; deadline: number };

export type HoldClock = {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

const systemClock: HoldClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Holds at most one confirmed decision for `holdMs` before handing it to `commit`. Undo, a project switch and
 * `dispose` (window closing) drop the decision without sending anything (fail closed).
 */
export class DecisionHold {
  private held: HeldDecision | null = null;
  private timer: unknown = null;
  private readonly listeners = new Set<(held: HeldDecision | null) => void>();
  private readonly commit: (entry: DecisionOutboxEntry) => void;
  private readonly holdMs: number;
  private readonly clock: HoldClock;

  constructor(commit: (entry: DecisionOutboxEntry) => void, holdMs = DECISION_HOLD_MS, clock: HoldClock = systemClock) {
    this.commit = commit;
    this.holdMs = holdMs;
    this.clock = clock;
  }

  get current(): HeldDecision | null {
    return this.held;
  }

  subscribe(listener: (held: HeldDecision | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Starts the hold. Returns false, and changes nothing, if another decision is already held. */
  hold(entry: DecisionOutboxEntry): boolean {
    if (this.held) return false;
    const heldAt = this.clock.now();
    this.held = { entry, heldAt, deadline: heldAt + this.holdMs };
    this.timer = this.clock.setTimeout(() => this.sendNow(), this.holdMs);
    this.emit();
    return true;
  }

  /** Drops the held decision; nothing is sent. Returns what was dropped. */
  undo(): DecisionOutboxEntry | null {
    return this.release();
  }

  /** Ends the hold early (or on expiry) and hands the decision to `commit`. */
  sendNow(): DecisionOutboxEntry | null {
    const entry = this.release();
    if (entry) this.commit(entry);
    return entry;
  }

  /** Drops the held decision if it belongs to another project than `projectId`. Returns what was dropped. */
  dropUnlessProject(projectId: string | null): DecisionOutboxEntry | null {
    if (!this.held || this.held.entry.projectId === projectId) return null;
    return this.release();
  }

  /** The window is going away: drop the held decision without sending it. */
  dispose(): void {
    this.release();
    this.listeners.clear();
  }

  private release(): DecisionOutboxEntry | null {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    const entry = this.held?.entry ?? null;
    this.held = null;
    if (entry) this.emit();
    return entry;
  }

  private emit() {
    for (const listener of this.listeners) listener(this.held);
  }
}

/**
 * Sends review decisions one at a time. A decision that becomes ready while another is in flight (a hold that expires
 * during an outbox retry, say) is queued and sent afterwards, in order, instead of being dropped. The same request is
 * queued at most once.
 */
export class SerialReviewSender {
  private busy = false;
  private readonly queue: Array<{ entry: ClientOutboxEntry; isRetry: boolean }> = [];
  private readonly send: (entry: ClientOutboxEntry, isRetry: boolean) => Promise<void>;

  constructor(send: (entry: ClientOutboxEntry, isRetry: boolean) => Promise<void>) {
    this.send = send;
  }

  get sending(): boolean {
    return this.busy;
  }

  get queued(): readonly ClientOutboxEntry[] {
    return this.queue.map(q => q.entry);
  }

  async submit(entry: ClientOutboxEntry, isRetry = false): Promise<void> {
    if (this.busy) {
      if (!this.queue.some(q => q.entry.requestId === entry.requestId)) this.queue.push({ entry, isRetry });
      return;
    }
    this.busy = true;
    try {
      await this.send(entry, isRetry);
    } finally {
      this.busy = false;
      const next = this.queue.shift();
      if (next) void this.submit(next.entry, next.isRetry);
    }
  }
}
