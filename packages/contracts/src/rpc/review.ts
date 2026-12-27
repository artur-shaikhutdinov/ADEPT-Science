import { z } from "zod";
import {
  adversarialReviewSchema,
  bindingReviewCommandSchema,
  bindingWithdrawCommandSchema,
  objectionDecisionSchema,
  reviewDispatchCommandSchema,
  type EventRecord,
  type Receipt,
  type reviewObjectionInputSchema,
  type ReviewVerdict,
  type WithdrawalReceipt,
} from "../browser.ts";
import { returns, optional, text, requiredText, asSent, projectId, requestId } from "./shared.ts";

const review = adversarialReviewSchema.shape;
const objection = objectionDecisionSchema.shape;

/** What a reviewer would get from `review.dispatch`, shown to the user before it is sent. */
export type EvidencePacketPreview = {
  attemptId: string;
  bindingId: string;
  digest: string;
  artifactDigest: string;
  sourceDigest: string;
  inputRevision: string;
  sourceLength: number;
  sourceTruncated: boolean;
  maxSourceChars: number;
  checksCount: number;
  includedSections: string[];
  excludedSections: string[];
};

export type ReviewDispatchResult = {
  reviewId: string;
  attempt: string;
  bindingId: string;
  origin: "harness_dispatch";
  reviewerProfileId: string;
  requestedModel: string | null;
  resolvedModel: string | null;
  modelSelectionVerified: boolean;
  reviewerSessionId: string;
  reviewerTurnId: string;
  evidencePacketDigest: string;
  sourceTruncated: boolean;
  verdict: ReviewVerdict;
  summary: string;
  objections: z.output<typeof reviewObjectionInputSchema>[];
};

export const reviewMethods = {
  /** Refuses unknown fields, as before the map. */
  "review.submit": returns<Receipt>()({
    params: bindingReviewCommandSchema,
    invalid: "Invalid binding review fields",
    errors: [
      "PROJECT_NOT_OPEN",
      "PROJECT_MISMATCH",
      "REVIEW_CONFLICT",
      "CANDIDATE_INELIGIBLE",
      "REQUEST_ID_REUSED",
      "RECOVERY_REQUIRED",
    ],
  }),
  /** Withdraws the decision in force on a candidate, with an event of its own (#110). Refuses unknown fields. */
  "review.withdraw": returns<WithdrawalReceipt>()({
    params: bindingWithdrawCommandSchema,
    invalid: "Invalid review withdrawal fields",
    errors: ["PROJECT_NOT_OPEN", "PROJECT_MISMATCH", "REVIEW_CONFLICT", "REQUEST_ID_REUSED", "RECOVERY_REQUIRED"],
  }),
  "review.record": returns<EventRecord>()({
    params: z.object({
      projectId,
      requestId,
      reviewId: asSent(review.reviewId),
      attempt: asSent(review.attempt),
      bindingId: optional(asSent(review.bindingId)),
      /** Only looked at to refuse "harness_dispatch": the host records every review of this method as "manual_import". */
      origin: z.unknown().optional(),
      reviewerProfileId: asSent(review.reviewerProfileId),
      reviewerModel: optional(asSent(review.reviewerModel)),
      requestedModel: optional(asSent(review.requestedModel)),
      resolvedModel: optional(asSent(review.resolvedModel)),
      modelSelectionVerified: review.modelSelectionVerified,
      reviewerSessionId: optional(asSent(review.reviewerSessionId)),
      reviewerTurnId: optional(asSent(review.reviewerTurnId)),
      /** Empty counts as left out. */
      evidencePacketDigest: optional(z.literal("").or(review.evidencePacketDigest.unwrap())),
      verdict: review.verdict,
      summary: asSent(review.summary),
      evidenceDigests: optional(review.evidenceDigests.unwrap()),
      objections: optional(asSent(review.objections.unwrap())),
    }),
    invalid: "Invalid AdversarialReview payload",
    errors: ["PROJECT_NOT_OPEN", "ATTEMPT_NOT_FOUND", "REQUEST_ID_REUSED", "RECOVERY_REQUIRED"],
  }),
  "review.packet.preview": returns<EvidencePacketPreview>()({
    params: z.object({
      projectId,
      attempt: requiredText("attempt"),
      /** Blank means the default binding. */
      bindingId: optional(text("bindingId")),
    }),
    errors: ["PROJECT_NOT_OPEN", "CORRUPT_STORE", "RECOVERY_REQUIRED"],
  }),
  "review.dispatch": returns<ReviewDispatchResult>()({
    params: reviewDispatchCommandSchema.extend({
      projectId,
      requestId,
      /** Blank or left out: the reviewer in the host settings. */
      reviewerProfileId: optional(z.string().trim().max(128)),
    }),
    invalid: "Invalid review.dispatch fields",
    errors: [
      "PROJECT_NOT_OPEN",
      "HARNESS_UNAVAILABLE",
      "REVIEW_CONFLICT",
      "REQUEST_ID_REUSED",
      "CORRUPT_STORE",
      "RECOVERY_REQUIRED",
    ],
  }),
  "review.objection.decide": returns<EventRecord>()({
    params: z.object({
      projectId,
      requestId,
      objectionId: asSent(objection.objectionId),
      reviewId: asSent(objection.reviewId),
      status: objection.status,
      reason: asSent(objection.reason),
      /** Empty counts as left out. */
      resolvedByAttempt: optional(z.literal("").or(asSent(objection.resolvedByAttempt.unwrap()))),
    }),
    invalid: "Invalid ObjectionDecided payload",
    errors: ["PROJECT_NOT_OPEN", "REVIEW_CONFLICT", "ATTEMPT_NOT_FOUND", "REQUEST_ID_REUSED", "RECOVERY_REQUIRED"],
  }),
};
