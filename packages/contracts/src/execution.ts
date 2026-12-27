import { ServiceError } from "./failures.ts";
import { identifier } from "./primitives.ts";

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
  /** Set when git was not run for this snapshot because its hardening could not be guaranteed (#51). */
  gitUnavailable?: string;
};

export type SandboxNetworkPolicy = "deny" | "loopback";

export const SANDBOX_CONTROLS = [
  "fs-ro-inputs",
  "fs-staging-only",
  "net-deny",
  "env-scrub",
  "proc-tree-kill",
  "mem-limit",
  "proc-limit",
  "timeout",
  "output-limit",
] as const;

export type SandboxControl = (typeof SANDBOX_CONTROLS)[number];

export type SandboxDriverKind = "bwrap" | "seatbelt" | "win-job-appcontainer" | "win-job" | "none";

export type SandboxGrant = {
  network: SandboxNetworkPolicy;
  timeoutMs: number;
  /** Memory cap. Linux: cgroup `memory.max` with swap off (`memory.swap.max` 0); Windows: Job Object memory limit. */
  maxMemoryMiB: number;
  /**
   * Process cap. Windows counts processes (Job Object `ActiveProcessLimit`). Linux counts tasks, so every thread
   * counts too (cgroup `pids.max`, set to this value plus the two bwrap processes). To keep thread pools inside the
   * cap, the sandbox sets OPENBLAS/OMP/MKL thread counts and `NUMEXPR_MAX_THREADS` to
   * `max(1, min(nproc, floor(maxProcesses / 2)))` unless `allowEnv` passes the host's value through.
   */
  maxProcesses: number;
  maxOutputBytes: number;
  allowEnv: string[];
  requireOsSandbox: boolean;
  /**
   * Controls the caller cannot run without (SEC-06). When one of them is not in the platform's `enforcedControls`,
   * the run is refused with `SANDBOX_DENIED` instead of running with it in `degradedControls`. Absent means `[]`.
   */
  requiredControls?: SandboxControl[];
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

/** How an attempt ended, from its AttemptTerminal event. */
export type AttemptTerminalRecord = {
  outcome: AttemptOutcome;
  exitCode: number | null;
  signal: string | null;
  reason: string;
  limitExceeded?: string;
  sandbox?: SandboxReport;
  outputs?: FrozenFileEntry[];
};

export type AttemptLifecycle = "requested" | "running" | "cancelling" | AttemptOutcome;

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

/** Every field of a grant; one that is missing here does not compile. */
const GRANT_FIELDS: Record<keyof SandboxGrant, true> = {
  network: true,
  timeoutMs: true,
  maxMemoryMiB: true,
  maxProcesses: true,
  maxOutputBytes: true,
  allowEnv: true,
  requireOsSandbox: true,
  requiredControls: true,
};

/**
 * Checks a requested grant and fills in the defaults; undefined or null means the default grant. An unknown field is
 * refused: a misspelled `requiredControls` would otherwise run without the control the caller asked for.
 */
export function normalizeSandboxGrant(partial?: Partial<SandboxGrant> | null): SandboxGrant {
  const base = defaultSandboxGrant();
  if (partial === undefined || partial === null) return base;
  if (typeof partial !== "object" || Array.isArray(partial)) {
    throw new ServiceError("INVALID_REQUEST", "Invalid sandbox grant");
  }
  const unknown = Object.keys(partial).find(key => !Object.hasOwn(GRANT_FIELDS, key));
  if (unknown !== undefined) {
    throw new ServiceError("INVALID_REQUEST", "Unknown sandbox grant field: " + unknown);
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
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 256 || maxOutputBytes > 64 * 1024 * 1024) {
    throw new ServiceError("INVALID_REQUEST", "maxOutputBytes out of range");
  }
  const allowEnv = partial.allowEnv ?? base.allowEnv;
  if (!Array.isArray(allowEnv) || allowEnv.some(k => typeof k !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))) {
    throw new ServiceError("INVALID_REQUEST", "allowEnv must contain valid variable names");
  }
  const requireOsSandbox = partial.requireOsSandbox ?? base.requireOsSandbox;
  if (typeof requireOsSandbox !== "boolean") {
    throw new ServiceError("INVALID_REQUEST", "requireOsSandbox must be boolean");
  }
  const requiredControls = partial.requiredControls ?? [];
  if (
    !Array.isArray(requiredControls) ||
    requiredControls.some(c => typeof c !== "string" || !(SANDBOX_CONTROLS as readonly string[]).includes(c))
  ) {
    throw new ServiceError("INVALID_REQUEST", "requiredControls must contain known sandbox controls");
  }
  return {
    network,
    timeoutMs,
    maxMemoryMiB,
    maxProcesses,
    maxOutputBytes,
    allowEnv: [...new Set(allowEnv)].sort(),
    requireOsSandbox,
    // Omitted when empty, so grants recorded before SEC-06 keep the same shape and digest.
    ...(requiredControls.length ? { requiredControls: [...new Set(requiredControls)].sort() } : {}),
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

/** The attempt ID is the name of a folder. The IDs are ASCII, so this is the limit in bytes and in UTF-16 units too. */
export const ATTEMPT_ID_MAX = 255;

/** Whether an attempt ID can be the name of a folder. A journal can hold others: a project can come from anywhere. */
export function isAttemptFolderName(attemptId: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(attemptId) && !/^\.\.?$/.test(attemptId) && attemptId.length <= ATTEMPT_ID_MAX;
}

export function validateScriptRunSpec(value: unknown): ScriptRunSpec {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ServiceError("INVALID_REQUEST", "Expected a script run specification");
  }
  const s = value as ScriptRunSpec;
  if (!identifier(s.attemptId) || !identifier(s.requestId)) {
    throw new ServiceError("INVALID_REQUEST", "attemptId and requestId are required");
  }
  if (s.attemptId.length > ATTEMPT_ID_MAX) {
    throw new ServiceError("INVALID_REQUEST", `attemptId must have at most ${ATTEMPT_ID_MAX} characters`);
  }
  if (!isAttemptFolderName(s.attemptId)) {
    throw new ServiceError("INVALID_REQUEST", "attemptId contains unsupported characters");
  }
  const entrypointPath = normalizeLogicalPath(s.entrypointPath);
  const rawInputs = s.inputPaths ?? [];
  if (!Array.isArray(rawInputs)) {
    throw new ServiceError("INVALID_REQUEST", "inputPaths must be an array of relative paths");
  }
  const inputPaths = rawInputs.map(p => normalizeLogicalPath(p));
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
