export const bindingId = "oscillator.period";
export type Decision = "Accepted" | "Rejected";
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
export type Receipt = Pick<Review, "projectId" | "requestId" | "candidate" | "decision" | "bindingId" | "reason"> & {
  eventId: string; seq: number; actor: string | null;
};
export type FailureCode = "INVALID_REQUEST" | "PROJECT_MISMATCH" | "REQUEST_ID_REUSED" |
  "REVIEW_CONFLICT" | "CANDIDATE_INELIGIBLE" | "RECOVERY_REQUIRED" | "TRANSPORT_ERROR" | "SERVICE_ERROR";
export type Failure = {version: 1; code: FailureCode; message: string; details?: unknown};
export class ServiceError extends Error {
  readonly failure: Failure;
  constructor(code: FailureCode, message: string, details?: unknown) {
    super(message);
    this.failure = {version: 1, code, message, ...(details === undefined ? {} : {details})};
  }
}
export function failureOf(error: unknown, fallback: FailureCode = "SERVICE_ERROR"): Failure {
  return error instanceof ServiceError ? error.failure :
    {version: 1, code: fallback, message: error instanceof Error ? error.message : String(error)};
}
export function identifier(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 512;
}
export function reviewCommand(value: unknown): Review {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ServiceError("INVALID_REQUEST", "Expected a review command");
  const r = value as Review;
  const keys = ["projectId", "requestId", "bindingId", "candidate", "decision", "expectedAccepted", "expectedTarget", "reason"];
  if (Object.keys(r).some(k => !keys.includes(k)) || !identifier(r.projectId) || !identifier(r.requestId) ||
      r.bindingId !== bindingId || !identifier(r.candidate) || !identifier(r.expectedTarget) ||
      !(r.expectedAccepted === null || identifier(r.expectedAccepted)) ||
      !(r.decision === "Accepted" || r.decision === "Rejected") ||
      !(r.reason === undefined || (r.decision === "Rejected" && typeof r.reason === "string" && r.reason.length <= 2048))) {
    throw new ServiceError("INVALID_REQUEST", "Invalid review fields");
  }
  return r;
}
