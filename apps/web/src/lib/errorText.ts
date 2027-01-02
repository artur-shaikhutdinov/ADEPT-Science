import type { Failure, FailureCode } from "../../../../packages/contracts/src/browser.ts";
import type { MessageKey, Translate } from "../i18n/index.ts";
import { ClientRpcError } from "../transport/client.ts";

/** What a failure of the host means for the user, or null if its code says nothing about that. */
const MEANING: Record<FailureCode, MessageKey | null> = {
  INVALID_REQUEST: "hostError.INVALID_REQUEST",
  PROJECT_MISMATCH: "hostError.PROJECT_MISMATCH",
  REQUEST_ID_REUSED: "hostError.REQUEST_ID_REUSED",
  REVIEW_CONFLICT: "hostError.REVIEW_CONFLICT",
  CANDIDATE_INELIGIBLE: "hostError.CANDIDATE_INELIGIBLE",
  RECOVERY_REQUIRED: "hostError.RECOVERY_REQUIRED",
  TRANSPORT_ERROR: "hostError.TRANSPORT_ERROR",
  SERVICE_ERROR: null,
  SANDBOX_DENIED: "hostError.SANDBOX_DENIED",
  RESOURCE_LIMIT_EXCEEDED: "hostError.RESOURCE_LIMIT_EXCEEDED",
  ATTEMPT_UNCERTAIN: "hostError.ATTEMPT_UNCERTAIN",
  ATTEMPT_ACTIVE: "hostError.ATTEMPT_ACTIVE",
  ARTIFACT_NOT_FOUND: "hostError.ARTIFACT_NOT_FOUND",
  ATTEMPT_NOT_FOUND: "hostError.ATTEMPT_NOT_FOUND",
  CANCEL_BLOCKED: "hostError.CANCEL_BLOCKED",
  UNAUTHORIZED: "hostError.UNAUTHORIZED",
  PROTOCOL_UNSUPPORTED: "hostError.PROTOCOL_UNSUPPORTED",
  PROJECT_ID_CONFLICT: "hostError.PROJECT_ID_CONFLICT",
  PROJECT_LOCKED: "hostError.PROJECT_LOCKED",
  PROJECT_NOT_OPEN: "hostError.PROJECT_NOT_OPEN",
  HARNESS_UNAVAILABLE: "hostError.HARNESS_UNAVAILABLE",
  CAPABILITY_UNSUPPORTED: "hostError.CAPABILITY_UNSUPPORTED",
  APPROVAL_REQUIRED: "hostError.APPROVAL_REQUIRED",
  APPROVAL_REVOKED: "hostError.APPROVAL_REVOKED",
  MODEL_PIN_VIOLATION: "hostError.MODEL_SELECTION_MISMATCH",
  MODEL_SELECTION_REJECTED: "hostError.MODEL_SELECTION_REJECTED",
  MODEL_SELECTION_MISMATCH: "hostError.MODEL_SELECTION_MISMATCH",
  CORRUPT_STORE: "hostError.CORRUPT_STORE",
  SNAPSHOT_CHANGED: "hostError.SNAPSHOT_CHANGED",
  EXTERNAL_DATA_MISSING: "data.externalMissing",
  LEAN_UNAVAILABLE: null,
  KEYCHAIN_UNAVAILABLE: "hostError.KEYCHAIN_UNAVAILABLE",
  WORKTREE_ERROR: null,
  REPRODUCIBILITY_FAILED: "hostError.REPRODUCIBILITY_FAILED",
  CONFIG_CONFLICT: "hostError.CONFIG_CONFLICT",
  PROJECT_NOT_FOUND: "hostError.PROJECT_NOT_FOUND",
  PROJECT_TOO_NEW: "hostError.PROJECT_TOO_NEW",
  PROJECT_HAS_LINK: "hostError.PROJECT_HAS_LINK",
};

/**
 * The host writes its messages in English. The user gets what the code means, or a text that says more about this case, and
 * the code and the message after it. A failure without either, or of a newer host, is shown as it is.
 */
export function failureText(t: Translate, { code, message }: Pick<Failure, "code" | "message">, text?: string): string {
  const key = MEANING[code];
  const meaning = text ?? (key && t(key));
  return meaning ? `${meaning} (${code} · ${message})` : message;
}

/** An error whose message is already in the language of the window. */
export class ErrorInWords extends ClientRpcError {}

/** The text for whatever was thrown. */
export function errorText(t: Translate, error: unknown): string {
  if (error instanceof ErrorInWords || !(error instanceof ClientRpcError))
    return error instanceof Error ? error.message : String(error);
  return failureText(t, error.failure);
}
