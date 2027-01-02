export type FailureCode =
  | "INVALID_REQUEST"
  | "PROJECT_MISMATCH"
  | "REQUEST_ID_REUSED"
  | "REVIEW_CONFLICT"
  | "CANDIDATE_INELIGIBLE"
  | "RECOVERY_REQUIRED"
  | "TRANSPORT_ERROR"
  | "SERVICE_ERROR"
  | "SANDBOX_DENIED"
  | "RESOURCE_LIMIT_EXCEEDED"
  | "ATTEMPT_UNCERTAIN"
  | "ATTEMPT_ACTIVE"
  | "ARTIFACT_NOT_FOUND"
  | "ATTEMPT_NOT_FOUND"
  | "CANCEL_BLOCKED"
  | "UNAUTHORIZED"
  | "PROTOCOL_UNSUPPORTED"
  | "PROJECT_ID_CONFLICT"
  | "PROJECT_LOCKED"
  | "PROJECT_NOT_OPEN"
  | "HARNESS_UNAVAILABLE"
  | "CAPABILITY_UNSUPPORTED"
  | "APPROVAL_REQUIRED"
  | "APPROVAL_REVOKED"
  | "MODEL_PIN_VIOLATION"
  | "MODEL_SELECTION_REJECTED"
  | "MODEL_SELECTION_MISMATCH"
  | "CORRUPT_STORE"
  | "EXTERNAL_DATA_MISSING"
  | "SNAPSHOT_CHANGED"
  | "LEAN_UNAVAILABLE"
  | "KEYCHAIN_UNAVAILABLE"
  | "WORKTREE_ERROR"
  | "REPRODUCIBILITY_FAILED"
  | "CONFIG_CONFLICT"
  | "PROJECT_NOT_FOUND"
  /** The project is intact, but a newer build wrote it. */
  | "PROJECT_TOO_NEW"
  /** `.adept` is a link or has one in it: `details.link` is its path from the project folder, with "/". */
  | "PROJECT_HAS_LINK";

export type Failure = {
  version: 1;
  code: FailureCode;
  message: string;
  details?: unknown;
};

/** `details.unsafeStart` of HARNESS_UNAVAILABLE: why an agent that is a batch file on Windows was not started. */
export type UnsafeStart = {
  reason: "argument" | "path" | "length";
  /** What cannot be passed. The argument itself is left out, since it can hold a key. */
  character?: string;
  executable: string;
};

/**
 * `details` of INVALID_REQUEST for a file that the user has chosen: a new one has the name of a file that is there, or the
 * file for a dataset has other contents than the dataset. `file` is its name without the folder.
 */
export type FileProblem = { fileProblem: "exists" | "contents"; file: string };

/**
 * `details` of INVALID_REQUEST when importing or indexing a dataset table fails, so the window can show a localized
 * message instead of raw English worker text.
 */
export type ImportProblem = {
  importProblem:
    | "empty_table"
    | "invalid_format"
    | "invalid_encoding"
    | "row_width"
    | "invalid_cell"
    | "line_too_long"
    | "disk_space"
    | "source_changed"
    | "revision_conflict"
    | "local_only"
    | "invalid_upload"
    | "invalid_base64"
    | "invalid_dataset_id";
  row?: number;
  column?: string;
  expectedType?: string;
};

/**
 * `details` of a failure because Zotero gives no answer: not the Zotero of this computer, or not its web service. With
 * TRANSPORT_ERROR it tells Zotero from the host. Without these details that code means that the host itself is lost.
 */
export type ZoteroUnreachable = {
  zotero: "desktop" | "web";
  /** False if there was no connection, so that Zotero cannot have got the request. */
  sent: boolean;
};

/**
 * `details` of ATTEMPT_UNCERTAIN from `zotero.*`: the plan whose receipt has to be checked. It can be another one than the
 * plan of the request. That one has written nothing then.
 */
export type ZoteroUncertain = Partial<ZoteroUnreachable> & { planId: string };

/**
 * `details` of REVIEW_CONFLICT from `zotero.sync.apply` without `resolveConflicts`: the fields in conflict, which it would
 * overwrite.
 */
export type ZoteroConflicts = { conflicts: string[] };

/**
 * What the main process of the desktop app answers the window for a call of the host. An error that goes through Electron
 * keeps only its message, so a failure goes as a value, with its code and details.
 */
export type DesktopAnswer<T = unknown> = { ok: true; result: T } | { ok: false; failure: Failure };

export class ServiceError extends Error {
  readonly failure: Failure;
  constructor(code: FailureCode, message: string, details?: unknown) {
    super(message);
    this.failure = {
      version: 1,
      code,
      message,
      ...(details === undefined ? {} : { details }),
    };
  }
}

export function failureOf(error: unknown, fallback: FailureCode = "SERVICE_ERROR"): Failure {
  return error instanceof ServiceError
    ? error.failure
    : {
        version: 1,
        code: fallback,
        message: error instanceof Error ? error.message : String(error),
      };
}
