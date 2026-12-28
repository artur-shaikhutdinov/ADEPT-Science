import { z } from "zod";
import { ServiceError } from "./failures.ts";
import { bindingId, identifier, sha256Schema, bindingIdSchema } from "./primitives.ts";

export type Decision = "Accepted" | "Rejected";

/** What became of the last decision on a candidate. A withdrawn one is no longer in force, and the candidate can be decided again. */
export type DecisionStatus = Decision | "Withdrawn";

/** Whether a decision on the candidate is in force. */
export function isDecided(status: DecisionStatus | undefined): status is Decision {
  return status === "Accepted" || status === "Rejected";
}

export type Review = {
  projectId: string;
  requestId: string;
  bindingId: typeof bindingId;
  candidate: string;
  decision: Decision;
  expectedAccepted: string | null;
  expectedTarget: string;
  reason?: string;
};

export type Receipt = {
  projectId: string;
  requestId: string;
  bindingId: string;
  candidate: string;
  /** "Withdrawn" only for a request that withdrew a decision (`WithdrawalReceipt`). */
  decision: DecisionStatus;
  reason?: string;
  eventId: string;
  seq: number;
  actor: string | null;
  /** When the decision was committed (ISO 8601, the journal event's `ts`). Absent for events written without one. */
  at?: string;
};

/** The receipt of `review.withdraw` (#110). The withdrawn decision keeps its own event and receipt in the journal. */
export type WithdrawalReceipt = Receipt & {
  decision: "Withdrawn";
  reason: string;
  previousDecision: Decision;
  withdrawnEventId: string;
  withdrawnSeq: number;
};

/** One decision on a candidate of a binding, or the withdrawal of one, in the order of the journal. */
export type DecisionHistoryEntry = {
  seq: number;
  eventId: string;
  requestId: string;
  candidate: string;
  decision: DecisionStatus;
  /** The target and the published candidate of the binding just before this event. */
  target: string;
  previousAccepted: string | null;
  actor: string | null;
  reason?: string;
  at?: string;
  /** Only of a withdrawal: which decision it withdrew. */
  previousDecision?: Decision;
  withdrawnEventId?: string;
};

export const REVIEW_REASON_MAX = 2048;

/**
 * FUN-02 (#79): a Rejected decision must say why. The reason must be non-empty after trimming and at most
 * REVIEW_REASON_MAX characters, with no minimum length ("OOM" and "NaN" are valid reasons). This is checked at
 * ingress only: journal replay still accepts older Rejected events that have no reason.
 */
export function isRejectionReason(value: unknown): value is string {
  return typeof value === "string" && value.length <= REVIEW_REASON_MAX && value.trim().length > 0;
}

export function reviewCommand(value: unknown): Review {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ServiceError("INVALID_REQUEST", "Expected a review command");
  }
  const r = value as Review;
  const keys = [
    "projectId",
    "requestId",
    "bindingId",
    "candidate",
    "decision",
    "expectedAccepted",
    "expectedTarget",
    "reason",
  ];
  if (
    Object.keys(r).some(k => !keys.includes(k)) ||
    !identifier(r.projectId) ||
    !identifier(r.requestId) ||
    r.bindingId !== bindingId ||
    !identifier(r.candidate) ||
    !identifier(r.expectedTarget) ||
    !(r.expectedAccepted === null || identifier(r.expectedAccepted)) ||
    !(r.decision === "Accepted" || r.decision === "Rejected") ||
    !(r.decision === "Rejected" ? isRejectionReason(r.reason) : r.reason === undefined)
  ) {
    throw new ServiceError("INVALID_REQUEST", "Invalid review fields");
  }
  return r;
}

export const bindingReviewCommandSchema = z
  .object({
    projectId: z.string().trim().min(1).max(512),
    requestId: z.string().trim().min(1).max(512),
    bindingId: bindingIdSchema.default(bindingId),
    candidate: z.string().trim().min(1).max(512),
    decision: z.enum(["Accepted", "Rejected"]),
    expectedAccepted: z.string().trim().min(1).max(512).nullable(),
    expectedTarget: z.string().trim().min(1).max(512),
    reason: z.string().max(REVIEW_REASON_MAX).optional(),
  })
  .strict()
  .refine(v => v.reason === undefined || v.decision === "Rejected", {
    message: "reason is only allowed for Rejected decisions",
  })
  .refine(v => v.decision !== "Rejected" || isRejectionReason(v.reason), {
    message: "reason is required for Rejected decisions",
    path: ["reason"],
  });

export type BindingReviewCommand = z.infer<typeof bindingReviewCommandSchema>;

export function bindingReviewCommand(value: unknown): BindingReviewCommand {
  const parsed = bindingReviewCommandSchema.safeParse(value);
  if (!parsed.success) {
    throw new ServiceError("INVALID_REQUEST", "Invalid binding review fields", parsed.error.issues);
  }
  return parsed.data;
}

/** Withdraws the decision in force on `candidate` (#110). `withdrawnEventId` is the event of that decision, from its receipt. */
export const bindingWithdrawCommandSchema = z.strictObject({
  projectId: z.string().trim().min(1).max(512),
  requestId: z.string().trim().min(1).max(512),
  bindingId: bindingIdSchema.default(bindingId),
  candidate: z.string().trim().min(1).max(512),
  withdrawnEventId: z.string().trim().min(1).max(512),
  expectedAccepted: z.string().trim().min(1).max(512).nullable(),
  expectedTarget: z.string().trim().min(1).max(512),
  reason: z.string().refine(isRejectionReason, { message: "reason is required to withdraw a decision" }),
});

export type BindingWithdrawCommand = z.infer<typeof bindingWithdrawCommandSchema>;

export function bindingWithdrawCommand(value: unknown): BindingWithdrawCommand {
  const parsed = bindingWithdrawCommandSchema.safeParse(value);
  if (!parsed.success) {
    throw new ServiceError("INVALID_REQUEST", "Invalid review withdrawal fields", parsed.error.issues);
  }
  return parsed.data;
}

export type ObjectionSeverity = "blocking" | "major" | "minor" | "note";
export type ObjectionCategory = "units" | "math" | "numerical" | "provenance" | "methodology";
export type ObjectionStatus = "open" | "addressed" | "waived" | "rejected";

export const reviewObjectionInputSchema = z.object({
  objectionId: z.string().trim().min(1).max(256),
  severity: z.enum(["blocking", "major", "minor", "note"]),
  category: z.enum(["units", "math", "numerical", "provenance", "methodology"]),
  summary: z.string().trim().min(1).max(2048),
});

export type ReviewObjection = {
  objectionId: string;
  reviewId: string;
  targetAttempt: string;
  bindingId: string;
  severity: ObjectionSeverity;
  category: ObjectionCategory;
  summary: string;
  status: ObjectionStatus;
  dispositionReason?: string;
  resolvedByAttempt?: string;
  resolvedSeq?: number;
};

export type ReviewOrigin = "harness_dispatch" | "manual_import";
export type ReviewVerdict = "approve" | "request-changes" | "reject" | "inconclusive" | "invalid";

export const adversarialReviewSchema = z.object({
  reviewId: z.string().trim().min(1).max(256),
  attempt: z.string().trim().min(1).max(256),
  bindingId: bindingIdSchema.default(bindingId),
  origin: z.enum(["harness_dispatch", "manual_import"]).default("manual_import"),
  reviewerProfileId: z.string().trim().min(1).max(128),
  reviewerModel: z.string().trim().max(256).nullable().optional(),
  requestedModel: z.string().trim().max(256).nullable().optional(),
  resolvedModel: z.string().trim().max(256).nullable().optional(),
  modelSelectionVerified: z.boolean().optional(),
  reviewerSessionId: z.string().trim().max(256).nullable().optional(),
  reviewerTurnId: z.string().trim().max(256).nullable().optional(),
  evidencePacketDigest: sha256Schema.optional(),
  verdict: z.enum(["approve", "request-changes", "reject", "inconclusive", "invalid"]),
  summary: z.string().trim().min(1).max(8192),
  summaryDigest: sha256Schema,
  evidenceDigests: z.array(sha256Schema).default([]),
  objections: z.array(reviewObjectionInputSchema).default([]),
});

export const reviewDispatchCommandSchema = z.object({
  attempt: z.string().trim().min(1).max(256),
  bindingId: bindingIdSchema.default(bindingId),
  reviewerProfileId: z.string().trim().min(1).max(128),
  reviewerModel: z.string().trim().max(256).nullable().optional(),
  expectedPacketDigest: sha256Schema.optional(),
  /** For a mock agent. A host refuses it, unless a test has allowed it in the options of the host. */
  testDirective: z.string().max(128).optional(),
});

export type ReviewDispatchCommand = z.infer<typeof reviewDispatchCommandSchema>;

export type AdversarialReview = {
  reviewId: string;
  attempt: string;
  bindingId: string;
  origin: ReviewOrigin;
  reviewerProfileId: string;
  reviewerModel?: string | null;
  requestedModel?: string | null;
  resolvedModel?: string | null;
  modelSelectionVerified?: boolean;
  reviewerSessionId?: string | null;
  reviewerTurnId?: string | null;
  evidencePacketDigest?: string;
  verdict: ReviewVerdict;
  summary: string;
  summaryDigest: string;
  evidenceDigests: string[];
  objectionIds: string[];
  seq: number;
};

export const objectionDecisionSchema = z.object({
  objectionId: z.string().trim().min(1).max(256),
  reviewId: z.string().trim().min(1).max(256),
  status: z.enum(["addressed", "waived", "rejected"]),
  reason: z.string().trim().min(1).max(2048),
  resolvedByAttempt: z.string().trim().min(1).max(256).optional(),
});

export type ObjectionDecision = z.infer<typeof objectionDecisionSchema>;

type OutboxRequest = {
  projectId: string;
  requestId: string;
  bindingId: string;
  candidate: string;
  expectedTarget: string;
  expectedAccepted: string | null;
  createdAt: string;
};

/** A decision that waits for its receipt, for `review.submit`. */
export type DecisionOutboxEntry = OutboxRequest & { decision: Decision; reason?: string };

/** A withdrawal that waits for its receipt, for `review.withdraw` (#110). */
export type WithdrawalOutboxEntry = OutboxRequest & {
  decision: "Withdrawn";
  reason: string;
  withdrawnEventId: string;
};

/** What a window keeps until the host has answered. Older windows only saved decisions, in the same form as now. */
export type ClientOutboxEntry = DecisionOutboxEntry | WithdrawalOutboxEntry;
