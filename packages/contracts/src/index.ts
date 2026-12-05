import { createHash } from "node:crypto";

export const digest = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return (
      "{" +
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

export function checkHash(hash: unknown): asserts hash is string {
  if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) {
    throw Error("Invalid object digest");
  }
}

export type CellExecution = {
  executionId: string;
  cell: string;
  revision: string;
  epoch: string;
  predecessors: string[] | null;
  output?: string;
};

export type Attempt = {
  attemptId: string;
  inputRevision: string;
  source: string;
  environment: string;
};

export type Check = {
  name: string;
  criterion: string;
  observed: number;
  passed: boolean;
};

export type ResultManifest = {
  schema: 1;
  attempt: Attempt;
  artifact: string;
  period: number;
  checks: Check[];
};

export type Command = {
  requestId: string;
  type: string;
  data: Record<string, unknown>;
};

export type EventRecord = Command & { seq: number; fingerprint: string } & (
  | { schema: 1 }
  | { schema: 2; projectId: string; eventId: string; actor: string; checksum: string }
);

export function provenance(trace: CellExecution[], id: string) {
  const end = trace.findIndex(e => e.executionId === id);
  if (end < 0) return { status: "unknown" as const };
  const result = trace[end];
  const prior = trace.slice(0, end).filter(e => e.epoch === result.epoch);
  const chain = result.predecessors?.map(p => prior.find(e => e.executionId === p));
  if (!chain || chain.some(e => !e || !e.revision)) return { status: "unknown" as const };
  return { status: "observed" as const, execution: result, predecessors: chain };
}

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

export type Receipt = Pick<
  Review,
  "projectId" | "requestId" | "candidate" | "decision" | "bindingId" | "reason"
> & {
  eventId: string;
  seq: number;
  actor: string | null;
};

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
  | "ATTEMPT_NOT_FOUND"
  | "CANCEL_BLOCKED";

export type Failure = {
  version: 1;
  code: FailureCode;
  message: string;
  details?: unknown;
};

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

export function identifier(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 512;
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
    !(
      r.reason === undefined ||
      (r.decision === "Rejected" && typeof r.reason === "string" && r.reason.length <= 2048)
    )
  ) {
    throw new ServiceError("INVALID_REQUEST", "Invalid review fields");
  }
  return r;
}

// --- V-02 execution, frozen snapshot, and sandbox contracts ---

export type FrozenFileOrigin = "tracked-clean" | "tracked-dirty" | "untracked" | "inline";

export type FrozenFileEntry = {
  logicalPath: string;
  digest: string;
  size: number;
  origin: FrozenFileOrigin;
};

export type GitSnapshotMeta = {
  isRepo: boolean;
  head: string | null;
  dirty: boolean;
};

export type FrozenSnapshot = {
  schema: 1;
  entrypoint: FrozenFileEntry;
  inputs: FrozenFileEntry[];
  git: GitSnapshotMeta | null;
};

export type SandboxNetworkPolicy = "deny" | "loopback";

export type SandboxControl =
  | "fs-ro-inputs"
  | "fs-staging-only"
  | "net-deny"
  | "env-scrub"
  | "proc-tree-kill"
  | "mem-limit"
  | "proc-limit"
  | "timeout"
  | "output-limit";

export type SandboxDriverKind =
  | "bwrap"
  | "seatbelt"
  | "win-job-appcontainer"
  | "win-job"
  | "none";

export type SandboxGrant = {
  network: SandboxNetworkPolicy;
  timeoutMs: number;
  maxMemoryMiB: number;
  maxProcesses: number;
  maxOutputBytes: number;
  allowEnv: string[];
  requireOsSandbox: boolean;
};

export type SandboxDegradedControl = {
  control: SandboxControl;
  reason: string;
};

export type SandboxReport = {
  platform: string;
  driver: SandboxDriverKind;
  enforcedControls: SandboxControl[];
  degradedControls: SandboxDegradedControl[];
};

export type AttemptOutcome = "completed" | "failed" | "cancelled" | "unknown";

export type AttemptLifecycle =
  | "requested"
  | "running"
  | "cancelling"
  | AttemptOutcome;

export type LogStreamName = "stdout" | "stderr";

export type LogChunkRef = {
  stream: LogStreamName;
  chunkIndex: number;
  byteOffset: number;
  byteLength: number;
  digest: string;
};

export type ScriptRuntime = "python" | "node";

export type ScriptRunSpec = {
  attemptId: string;
  requestId: string;
  entrypointPath: string;
  inputPaths?: string[];
  args?: string[];
  runtime?: ScriptRuntime;
  grant?: Partial<SandboxGrant>;
};

export function defaultSandboxGrant(): SandboxGrant {
  return {
    network: "deny",
    timeoutMs: 60_000,
    maxMemoryMiB: 1024,
    maxProcesses: 64,
    maxOutputBytes: 16 * 1024 * 1024,
    allowEnv: [],
    requireOsSandbox: true,
  };
}

export function normalizeSandboxGrant(partial?: Partial<SandboxGrant>): SandboxGrant {
  const base = defaultSandboxGrant();
  if (!partial) return base;
  if (typeof partial !== "object" || Array.isArray(partial)) {
    throw new ServiceError("INVALID_REQUEST", "Invalid sandbox grant");
  }
  const network = partial.network ?? base.network;
  if (network !== "deny" && network !== "loopback") {
    throw new ServiceError("INVALID_REQUEST", "Unsupported sandbox network policy");
  }
  const timeoutMs = partial.timeoutMs ?? base.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 600_000) {
    throw new ServiceError("INVALID_REQUEST", "timeoutMs must be between 100 and 600000");
  }
  const maxMemoryMiB = partial.maxMemoryMiB ?? base.maxMemoryMiB;
  if (!Number.isInteger(maxMemoryMiB) || maxMemoryMiB < 32 || maxMemoryMiB > 65_536) {
    throw new ServiceError("INVALID_REQUEST", "maxMemoryMiB must be between 32 and 65536");
  }
  const maxProcesses = partial.maxProcesses ?? base.maxProcesses;
  if (!Number.isInteger(maxProcesses) || maxProcesses < 1 || maxProcesses > 512) {
    throw new ServiceError("INVALID_REQUEST", "maxProcesses must be between 1 and 512");
  }
  const maxOutputBytes = partial.maxOutputBytes ?? base.maxOutputBytes;
  if (
    !Number.isInteger(maxOutputBytes) ||
    maxOutputBytes < 256 ||
    maxOutputBytes > 64 * 1024 * 1024
  ) {
    throw new ServiceError("INVALID_REQUEST", "maxOutputBytes out of range");
  }
  const allowEnv = partial.allowEnv ?? base.allowEnv;
  if (
    !Array.isArray(allowEnv) ||
    allowEnv.some(k => typeof k !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
  ) {
    throw new ServiceError("INVALID_REQUEST", "allowEnv must contain valid variable names");
  }
  const requireOsSandbox = partial.requireOsSandbox ?? base.requireOsSandbox;
  if (typeof requireOsSandbox !== "boolean") {
    throw new ServiceError("INVALID_REQUEST", "requireOsSandbox must be boolean");
  }
  return {
    network,
    timeoutMs,
    maxMemoryMiB,
    maxProcesses,
    maxOutputBytes,
    allowEnv: [...new Set(allowEnv)].sort(),
    requireOsSandbox,
  };
}

export function normalizeLogicalPath(raw: string): string {
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) {
    throw new ServiceError("INVALID_REQUEST", "Invalid relative path");
  }
  const posix = raw.replace(/\\/g, "/").replace(/^\.\//, "");
  if (posix.startsWith("/") || /^[A-Za-z]:/.test(posix)) {
    throw new ServiceError("INVALID_REQUEST", "Path must be relative to workspace root: " + raw);
  }
  const parts = posix.split("/").filter(Boolean);
  if (!parts.length || parts.some(part => part === "." || part === "..")) {
    throw new ServiceError("INVALID_REQUEST", "Path traversal is not permitted: " + raw);
  }
  return parts.join("/");
}

export function validateScriptRunSpec(value: unknown): ScriptRunSpec {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ServiceError("INVALID_REQUEST", "Expected a script run specification");
  }
  const s = value as ScriptRunSpec;
  if (!identifier(s.attemptId) || !identifier(s.requestId)) {
    throw new ServiceError("INVALID_REQUEST", "attemptId and requestId are required");
  }
  if (!/^[A-Za-z0-9._-]+$/.test(s.attemptId) || s.attemptId === "." || s.attemptId === "..") {
    throw new ServiceError("INVALID_REQUEST", "attemptId contains unsupported characters");
  }
  const entrypointPath = normalizeLogicalPath(s.entrypointPath);
  const inputPaths = (s.inputPaths ?? []).map(p => normalizeLogicalPath(p));
  const args = s.args ?? [];
  if (!Array.isArray(args) || args.some(a => typeof a !== "string" || a.length > 4096)) {
    throw new ServiceError("INVALID_REQUEST", "args must be an array of strings");
  }
  const runtime = s.runtime ?? "python";
  if (runtime !== "python" && runtime !== "node") {
    throw new ServiceError("INVALID_REQUEST", "Unsupported script runtime: " + String(runtime));
  }
  const grant = normalizeSandboxGrant(s.grant);
  return {
    attemptId: s.attemptId,
    requestId: s.requestId,
    entrypointPath,
    inputPaths,
    args,
    runtime,
    grant,
  };
}
