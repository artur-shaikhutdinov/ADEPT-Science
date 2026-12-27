import { z } from "zod";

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

export type ReproducibilityCriterion = "bitwise" | "numerical" | "statistical" | "unavailable";

export type ReproducibilityCondition =
  "deterministic_local" | "seeded_stochastic" | "hardware_dependent" | "external_data_bound";

export const SUPPORTED_STATISTICAL_METHODS = ["tost_mean", "ci_equivalence"] as const;
export type StatisticalEquivalenceMethod = (typeof SUPPORTED_STATISTICAL_METHODS)[number];
export const MAX_STATISTICAL_RERUN_RUNS = 200;

export const SUPPORTED_EXECUTION_ENGINES = [
  "adept.script.python",
  "adept.script.node",
  "adept.science.oscillator",
  "adept.science.calibration",
] as const;
export type ExecutionEngineId = (typeof SUPPORTED_EXECUTION_ENGINES)[number];

export type ExecutionSpec = {
  engineId: ExecutionEngineId;
  engineVersion: string;
  entrypoint: string;
  sourceDigest: string;
  environmentDigest: string;
};

export type ReproducibilityStatisticalSpec = {
  method: StatisticalEquivalenceMethod;
  equivalenceMargin: number;
  confidenceLevel: number;
  runs: number;
  allowPartialSamples?: boolean;
};

export type ReproducibilitySpec = {
  criterion: ReproducibilityCriterion;
  conditions: ReproducibilityCondition[];
  atol?: number;
  rtol?: number;
  statistical?: ReproducibilityStatisticalSpec;
  seeds: Record<string, number>;
  knownNondeterminism: string[];
  environmentDigest: string;
};

export type TypedArtifactKind = "quantity" | "table" | "figure" | "proof" | "metrics" | "dataset_ref" | "custom";

export type TypedArtifactRef = z.infer<typeof typedArtifactRefSchema>;

/** A page of the bytes of an artifact, or of a part of it. */
export type ArtifactContent = {
  digest: string;
  mediaType: string;
  totalBytes: number;
  offset: number;
  byteLength: number;
  encoding: "base64" | "utf8";
  data: string;
  /** Null after the last page. */
  nextOffset: number | null;
};

export type ResultManifestV2Check = {
  checkId?: string;
  artifactId?: string;
  name: string;
  engine?: string;
  criterion: string;
  observed: number | string | null;
  expected?: number | string | null;
  tolerance?: number;
  unit?: string;
  passed: boolean;
  blocking?: boolean;
  details?: Record<string, unknown>;
};

export type ResultManifestV2 = {
  schema: 2;
  attempt: Attempt;
  bindingId: string;
  domain?: "physics" | "engineering" | "mathematics" | "cs_ml" | "general";
  sourceDigest: string;
  environmentDigest: string;
  inputDigests: Record<string, string>;
  artifacts: TypedArtifactRef[];
  primaryArtifactId: string;
  checks: ResultManifestV2Check[];
  reproducibility: ReproducibilitySpec;
  execution?: ExecutionSpec;
  metadata?: Record<string, unknown>;
};

export type ResultManifest = ResultManifestV2;

export type NormalizedResultManifest = {
  schema: 2;
  attempt: Attempt;
  bindingId: string;
  primaryArtifactDigest: string;
  primaryValue: number | null;
  primaryUnit: string | null;
  primaryLabel: string;
  artifacts: TypedArtifactRef[];
  checks: ResultManifestV2Check[];
  sourceDigest: string;
  environmentDigest: string;
  inputDigests: Record<string, string>;
  reproducibility: ReproducibilitySpec | null;

  raw: ResultManifest;
};

export function normalizeResultManifest(
  manifest: ResultManifest,
  defaultBinding = bindingId,
): NormalizedResultManifest {
  const primary = manifest.artifacts.find(a => a.artifactId === manifest.primaryArtifactId)!;
  const primaryDigest = primary.digest;
  const primaryValue =
    primary?.kind === "quantity" && typeof primary.value === "number" && Number.isFinite(primary.value)
      ? primary.value
      : null;
  const primaryUnit = primary?.kind === "quantity" && typeof primary.unit === "string" ? primary.unit : null;
  return {
    schema: 2,
    attempt: manifest.attempt,
    bindingId: manifest.bindingId || defaultBinding,
    primaryArtifactDigest: primaryDigest,
    primaryValue,
    primaryUnit,
    primaryLabel: primary?.label ?? manifest.bindingId,
    artifacts: manifest.artifacts,
    checks: manifest.checks,
    sourceDigest: manifest.sourceDigest,
    environmentDigest: manifest.environmentDigest,
    inputDigests: manifest.inputDigests,
    reproducibility: manifest.reproducibility,
    raw: manifest,
  };
}

export type Command = {
  requestId: string;
  type: string;
  data: Record<string, unknown>;
};

export type EventRecord = Command & { seq: number; fingerprint: string } & {
  schema: 2;
  projectId: string;
  eventId: string;
  actor: string;
  ts?: string;
  checksum: string;
};

export type ScientificCheckIdentity = {
  checkId?: string;
  name?: string;
  engine?: string;
  criterion?: string;
  observed?: unknown;
  expected?: unknown;
  tolerance?: unknown;
  unit?: string;
  passed?: boolean;
  blocking?: boolean;
  // Manifest checks and verifications carry different kinds of details; deduplication does not read them.
  details?: unknown;
};

/**
 * Unified scientific check deduplication shared across Inspector, ComparisonPanel,
 * EvidencePacket, and tests.
 *
 * Rules:
 * 1. Richer `verifications` entries (carrying engine/expected/tolerance/checkId) are preferred.
 * 2. Truly independent verifications (distinct `checkId` or distinct `(name, engine, criterion, observed)`)
 *    are preserved.
 * 3. `manifest.checks` entries without a specific engine (or `engine === "manifest"`) are treated as
 *    summary mirrors and suppressed when a richer verification already covers the same normalized `name`
 *    (and `passed` state), preventing double counting (e.g. 6/6 instead of 3/3).
 */
export function deduplicateScientificChecks<T extends ScientificCheckIdentity>(
  manifestChecks?: readonly T[] | null,
  verifications?: readonly T[] | null,
): T[] {
  const out: T[] = [];
  const seenCheckIds = new Set<string>();
  const seenVerifSignatures = new Set<string>();
  const verifiedNames = new Set<string>();

  for (const v of verifications ?? []) {
    if (!v || !v.name) continue;
    const normName = v.name.trim().toLowerCase();
    const normEngine = (v.engine || "").trim().toLowerCase();
    const checkId = typeof v.checkId === "string" && v.checkId.trim() ? v.checkId.trim() : "";
    const sig = `${normName}::${normEngine}::${String(v.criterion ?? "").trim()}::${String(v.observed ?? "")}::${String(v.passed ?? "")}`;

    if (checkId) {
      if (seenCheckIds.has(checkId)) continue;
      seenCheckIds.add(checkId);
    } else {
      if (seenVerifSignatures.has(sig)) continue;
      seenVerifSignatures.add(sig);
    }
    verifiedNames.add(`${normName}::${String(v.passed ?? "")}`);
    out.push(v);
  }

  const seenManifest = new Set<string>();
  for (const m of manifestChecks ?? []) {
    if (!m || !m.name || (m.checkId && seenCheckIds.has(m.checkId))) continue;
    const normName = m.name.trim().toLowerCase();
    const normEngine = (m.engine || "").trim().toLowerCase();
    const isManifestMirror = !normEngine || normEngine === "manifest";
    if (isManifestMirror && verifiedNames.has(`${normName}::${String(m.passed ?? "")}`)) {
      continue;
    }
    const mSig = `${normName}::${normEngine || "manifest"}::${String(m.criterion ?? "").trim()}::${String(m.observed ?? "")}::${String(m.passed ?? "")}`;
    if (seenManifest.has(mSig) || seenVerifSignatures.has(mSig)) continue;
    seenManifest.add(mSig);
    out.push(m);
  }

  return out;
}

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

export type Receipt = {
  projectId: string;
  requestId: string;
  bindingId: string;
  candidate: string;
  decision: Decision;
  reason?: string;
  eventId: string;
  seq: number;
  actor: string | null;
  /** When the decision was committed (ISO 8601, the journal event's `ts`). Absent for events written without one. */
  at?: string;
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
 * `details` of REVIEW_CONFLICT from `zotero.sync.receipt` if the record in Zotero has other contents than were sent. The
 * write can do nothing any more, so the host does not wait for it.
 */
export type ZoteroRecordChanged = { changedRecord: string };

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

export function identifier(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 512;
}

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

// --- V-03 host protocol v1 and multi-harness contracts ---

export const PROTOCOL_VERSION = 1 as const;

export type RpcReqFrame = {
  kind: "req";
  id: string;
  method: string;
  params?: Record<string, unknown>;
  meta?: { projectId?: string; requestId?: string };
};

export type RpcResFrame =
  { kind: "res"; id: string; ok: true; result: unknown } | { kind: "res"; id: string; ok: false; failure: Failure };

export type RpcEvtFrame = {
  kind: "evt";
  streamId: string;
  topic: string;
  seq?: number;
  provisional?: boolean;
  payload: unknown;
};

/**
 * UX-01 (#80): progress of `host.sample.open`, sent as `evt` frames with `streamId = progressId` and
 * `provisional: true` to the calling connection only. Frames are not journaled and never mean "ready": only the RPC
 * result does. A frame announces the step that is starting; it is sent after the previous step's result is journaled.
 */
export const SAMPLE_PROGRESS_TOPIC = "host.sample.progress";
const invalidProgressId = "progressId must be 1-64 characters of [A-Za-z0-9_-]";
export const sampleProgressIdSchema = z
  .string({ error: invalidProgressId })
  .regex(/^[A-Za-z0-9_-]{1,64}$/, { error: invalidProgressId });
export const sampleKindSchema = z.enum(["oscillator", "gallery", "manuscript"]);
export const sampleProgressSchema = z
  .object({
    sample: sampleKindSchema,
    stage: z.enum(["preparing", "run", "calibration"]),
    attemptId: z.string().min(1).max(64).optional(),
    step: z.number().int().min(0),
    totalSteps: z.number().int().min(1),
    /** The project's journal length when the frame was sent (0 while a sample is built outside the host). */
    sequence: z.number().int().min(0),
  })
  .strict()
  .refine(v => v.step <= v.totalSteps, { message: "step exceeds totalSteps" });
export type SampleKind = z.infer<typeof sampleKindSchema>;
export type SampleProgress = z.infer<typeof sampleProgressSchema>;

export type RpcPingFrame = { kind: "ping"; ts: number };
export type RpcPongFrame = { kind: "pong"; ts: number };
export type RpcFrame = RpcReqFrame | RpcResFrame | RpcEvtFrame | RpcPingFrame | RpcPongFrame;

export type PermissionMode = "supervised" | "auto-edit" | "auto" | "full";
export const DEFAULT_PERMISSION_MODE: PermissionMode = "supervised";
export const PERMISSION_RANK: Record<PermissionMode, number> = {
  supervised: 0,
  "auto-edit": 1,
  auto: 2,
  full: 3,
};

export function validatePermissionMode(value: unknown): PermissionMode {
  if (value === undefined) return DEFAULT_PERMISSION_MODE;
  if (value === "supervised" || value === "auto-edit" || value === "auto" || value === "full") {
    return value;
  }
  throw new ServiceError("INVALID_REQUEST", "Invalid permission mode: " + String(value));
}

export type HarnessSupportTier = "tier-1" | "tier-2" | "experimental";
export type HarnessTransportKind = "acp" | "codex-app-server" | "stream-json";

export type HarnessCapabilities = {
  streaming: boolean;
  toolCalls: boolean;
  approvals: boolean;
  steering: boolean;
  cancellation: boolean;
  resume: boolean;
  usage: boolean;
  subagents: boolean;
  modelPinning: boolean;
  rawWireInspection: boolean;
};

export type HarnessProfile = {
  id: string;
  name: string;
  builtin: boolean;
  transport: HarnessTransportKind;
  executable: string;
  arguments: string[];
  fallbackTransport?: HarnessTransportKind;
  fallbackExecutable?: string;
  fallbackArguments?: string[];
  nativeBinary?: string;
  envRefs: string[];
  searchSubdirs?: string[];
  setupUrl?: string;
  tier: HarnessSupportTier;
};

export type HarnessDegradedControl = {
  control: keyof HarnessCapabilities;
  reason: string;
};

export type HarnessProbeResult = {
  profileId: string;
  name: string;
  builtin: boolean;
  tier: HarnessSupportTier;
  cliStatus: "found" | "missing" | "broken";
  cliPath: string | null;
  cliVersion: string | null;
  bridgeStatus: "not-needed" | "found" | "missing";
  bridgePath: string | null;
  bridgeVersion: string | null;
  authStatus: "ready" | "needs-login" | "unknown";
  authHint: string;
  activeSource?: AuthSourceKind;
  executableDigest?: string | null;
  /** Only from the host, for a custom agent that names keys. */
  credentialGrant?: CredentialGrantCheck;
  effectiveTransport: HarnessTransportKind | null;
  capabilities: HarnessCapabilities;
  degradedControls: HarnessDegradedControl[];
  ready: boolean;
};

/** What a client may decide about a harness approval. */
export type ClientApprovalDecision = "allow-once" | "allow-session" | "deny";

/** How an approval ended, as the journal records it. Only the host revokes one, when nobody may decide it any more. */
export type ApprovalDecision = ClientApprovalDecision | "revoked";

/** Why the host answered a request by itself: the user had allowed it for the session, or the session has the mode full. */
export type AutomaticApproval = "session" | "full";

/** The reason that an event gives, or undefined: a decision of the user, and every decision in an older journal. */
export const automaticApprovalOf = (raw: unknown): AutomaticApproval | undefined =>
  raw === "session" || raw === "full" ? raw : undefined;

/**
 * What makes an "Allow for the session" weaker than it reads: without an approved plan the Plan Gate still asks each time
 * for a request like this one.
 */
export type ApprovalNarrowing = "plan-gate";

/** The narrowing that an event gives, or undefined: there was none, or an older journal does not say so. */
export const approvalNarrowingOf = (raw: unknown): ApprovalNarrowing | undefined =>
  raw === "plan-gate" ? raw : undefined;

/** What a tool does, in the words of the Agent Client Protocol (`ToolKind`, protocol version 1). */
export const TOOL_KINDS = [
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
] as const;
export type ToolKind = (typeof TOOL_KINDS)[number];

/** The kind that an agent or an event gives, or undefined if it is none of the protocol. */
export const toolKindOf = (raw: unknown): ToolKind | undefined => TOOL_KINDS.find(kind => kind === raw);

/** One permission that an agent asks for beyond those it has. */
export type RequestedPermission = { access: "network" } | { access: "read" | "write"; path: string };

/** The permissions in an event or an inbox item, or undefined if it has none that can be read whole. */
export function requestedPermissionsOf(raw: unknown): RequestedPermission[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const list: RequestedPermission[] = [];
  for (const item of raw as unknown[]) {
    const { access, path } = (item ?? {}) as { access?: unknown; path?: unknown };
    if (access === "network") list.push({ access });
    else if ((access === "read" || access === "write") && typeof path === "string") list.push({ access, path });
    else return undefined;
  }
  return list;
}

/**
 * Where the requested command runs or the permissions hold, as the agent names it in an event or an inbox item. Null if
 * it gives no name that can be read, and undefined if nothing is said about it: a request for which the agent never names
 * one, or an older journal.
 */
export const requestedEnvironmentOf = (raw: unknown): string | null | undefined =>
  raw === undefined ? undefined : typeof raw === "string" && raw ? raw : null;

/** A harness approval as the journal records it, pending (no decision) or decided (`harness.approval.list`). */
export type ApprovalHistoryItem = {
  approvalId: string;
  sessionId: string;
  turnId: string;
  threadId?: string;
  toolName: string;
  /** As the agent gives it; absent in older journals and if the agent gives none. */
  toolKind?: ToolKind;
  summary: string;
  /** Only of a request for permissions. */
  permissions?: RequestedPermission[];
  /** As `requestedEnvironmentOf` reads it. */
  environment?: string | null;
  permissionMode: PermissionMode;
  requestedAt?: string;
  decision?: ApprovalDecision;
  /** Only if the host answered by itself. */
  automatic?: AutomaticApproval;
  /** Only of "allow-session". */
  narrowedBy?: ApprovalNarrowing;
  reason?: string;
  decidedBy?: string;
  decidedAt?: string;
};
/** A session in the journal. */
export type SessionRecord = {
  sessionId: string;
  profileId: string;
  provider: string;
  model: string | null;
  /** The mode the session started with, or the last lower one (SessionPermissionLowered). It never goes up. */
  permissionMode: PermissionMode;
  parentSessionId: string | null;
  effectiveTransport: HarnessTransportKind;
  capabilities: HarnessCapabilities;
  cliVersion: string | null;
  bridgeVersion: string | null;
};

/** A message between the host and an agent, as the wire log of the session keeps it: without secrets. */
export type WireRecord = {
  seq: number;
  ts: string;
  sessionId: string;
  turnId: string | null;
  direction: "in" | "out";
  packet: unknown;
};

export type TurnOutcome = "completed" | "cancelled" | "failed" | "stop_unconfirmed";

export type TokenUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
};

export type McpServerConfig = {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
};

export type ProposedPlanStep = {
  id: string;
  description: string;
  targetFiles?: string[];
};

export type PlanApprovalScope = {
  projectId: string;
  threadId?: string;
  sessionId: string;
  taskId: string;
  planId: string;
  revision: number;
  planDigest: string;
  taskPromptDigest: string;
  approvedAt: string;
  approvedBy: string;
};

export type ProposedPlanRevision = {
  revision: number;
  title: string;
  summary: string;
  steps: ProposedPlanStep[];
  planDigest: string;
  createdAt: string;
};

export type ProposedPlan = {
  planId: string;
  projectId?: string;
  threadId?: string;
  sessionId: string;
  turnId: string;
  taskId?: string;
  taskPrompt?: string;
  revision?: number;
  planDigest?: string;
  taskPromptDigest?: string;
  title: string;
  summary: string;
  steps: ProposedPlanStep[];
  revisions?: ProposedPlanRevision[];
  status: "pending" | "approved" | "rejected" | "executing" | "completed" | "aborted";
  createdAt: string;
  decidedAt?: string;
  decidedBy?: string;
  reason?: string;
  approvalScope?: PlanApprovalScope;
  executionPromptDigest?: string;
};

export type QueuedTurnItem = {
  queueId: string;
  sessionId: string;
  prompt: string;
  mode?: "research" | "plan" | "review";
  pinnedModel?: string | null;
  enqueuedAt: string;
};

export type ThreadLease = {
  leaseId: string;
  sessionId: string;
  clientId: string;
  acquiredAt: string;
};

export type NormalizedTurnEvent =
  | {
      type: "session.started";
      sessionId: string;
      profileId: string;
      model: string | null;
      permissionMode: PermissionMode;
    }
  /**
   * With `threadId`, for a turn of a chat, the host has already saved a message that was queued or steered. It tells a
   * window of a turn that it did not send itself.
   */
  | ({ type: "turn.started"; sessionId: string; turnId: string } & Partial<
      Pick<RunningTurn, "threadId" | "profileId" | "startedAt">
    >)
  /** `offset` is the length of the text of this turn before it, so that a client can join it to a `RunningTurn`. */
  | { type: "text.delta"; sessionId: string; turnId: string; text: string; offset?: number }
  | { type: "tool.call"; sessionId: string; turnId: string; toolCallId: string; name: string; input?: unknown }
  | { type: "tool.result"; sessionId: string; turnId: string; toolCallId: string; status: string; output?: unknown }
  | { type: "diff.updated"; sessionId: string; turnId: string; diff: string; files?: string[] }
  | { type: "plan.proposed"; sessionId: string; turnId: string; plan: ProposedPlan }
  | { type: "turn.queued"; sessionId: string; queueId: string; position: number }
  | {
      type: "approval.requested";
      sessionId: string;
      turnId: string;
      approvalId: string;
      toolName: string;
      toolKind?: ToolKind;
      summary: string;
      permissions?: RequestedPermission[];
      environment?: string | null;
    }
  | {
      type: "approval.resolved";
      sessionId: string;
      turnId: string;
      approvalId: string;
      decision: ApprovalDecision;
      reason?: string;
    }
  | { type: "usage.reported"; sessionId: string; turnId: string; usage: TokenUsage }
  | { type: "turn.completed"; sessionId: string; turnId: string; outcome: TurnOutcome; text: string; error?: string };

/**
 * A turn that runs while a client subscribes to the events, with its text so far. The first event after the answer goes on
 * where `text` ends. As all live text it is provisional and never evidence. The host keeps a limited part of it: if
 * `textStart` is not 0, as many characters are missing before `text`; only the end of the turn brings all of them.
 */
export type RunningTurn = {
  sessionId: string;
  turnId: string;
  /** Null if its client named no chat. */
  threadId: string | null;
  profileId: string;
  startedAt: number;
  textStart: number;
  text: string;
};

export type InboxItem = {
  id: string;
  kind: "approval" | "review" | "objection" | "plan" | "manuscript";
  projectId: string;
  projectRoot: string;
  summary: string;
  summaryKey?: string;
  summaryParams?: Record<string, string | number>;
  priority?: "critical" | "high" | "normal";
  createdAt?: string;
  consequenceKey?: string;
  consequenceParams?: Record<string, string | number>;
  targetTab?: "evidence" | "graph" | "manuscript";
  targetAttemptId?: string;
  targetThreadId?: string;
  targetObjectId?: string;
  sourceEventSeq?: number;
  payload: Record<string, unknown>;
};

/**
 * The inbox of all open projects: the answer of `host.inbox.list`, the payload of a `host.inbox` event, and with a
 * stream ID the answer of `host.inbox.subscribe`. The host raises `revision` when it finds other items than the last
 * time, so of two states the one with the lower revision is older. It starts again with each host.
 */
export type InboxState = { revision: number; items: InboxItem[] };

/** What a client sends to register an agent of its own. The host decides `builtin` and `transport` itself. */
export type CustomAcpProfileInput = Pick<HarnessProfile, "id" | "name" | "executable"> & Partial<HarnessProfile>;

export function validateCustomAcpProfile(raw: unknown): HarnessProfile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ServiceError("INVALID_REQUEST", "Expected a custom ACP profile object");
  }
  const p = raw as Record<string, unknown>;
  const id = p.id;
  if (typeof id !== "string" || !/^acp:[a-z0-9][a-z0-9._-]{0,62}$/.test(id)) {
    throw new ServiceError("INVALID_REQUEST", "Custom ACP profile id must match acp:<slug>");
  }
  const name = p.name;
  if (typeof name !== "string" || !name.trim() || name.length > 120 || name.includes("\0")) {
    throw new ServiceError("INVALID_REQUEST", "Invalid profile name");
  }
  const executable = p.executable;
  if (typeof executable !== "string" || !executable.trim() || executable.includes("\0")) {
    throw new ServiceError("INVALID_REQUEST", "Executable must be a non-empty command or path");
  }
  // Allow either a single command name on PATH or an absolute path; reject relative path traversal.
  const isAbs = executable.startsWith("/") || /^[A-Za-z]:[\\/]/.test(executable);
  if (!isAbs && (executable.includes("/") || executable.includes("\\") || executable.includes(".."))) {
    throw new ServiceError("INVALID_REQUEST", "Executable must be a command name on PATH or an absolute path");
  }
  const args = p.arguments ?? [];
  if (!Array.isArray(args) || args.some(a => typeof a !== "string" || a.includes("\0") || a.length > 4096)) {
    throw new ServiceError("INVALID_REQUEST", "arguments must be an array of strings without NUL");
  }
  const envRefs = p.envRefs ?? [];
  if (!Array.isArray(envRefs) || envRefs.some(k => typeof k !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))) {
    throw new ServiceError("INVALID_REQUEST", "envRefs must be an array of valid environment variable names");
  }
  let nativeBinary: string | undefined;
  if (p.nativeBinary !== undefined) {
    if (typeof p.nativeBinary !== "string" || !p.nativeBinary.trim() || p.nativeBinary.includes("\0")) {
      throw new ServiceError("INVALID_REQUEST", "Invalid nativeBinary");
    }
    nativeBinary = p.nativeBinary.trim();
  }
  const tier = (p.tier ?? "experimental") as HarnessSupportTier;
  if (tier !== "tier-1" && tier !== "tier-2" && tier !== "experimental") {
    throw new ServiceError("INVALID_REQUEST", "Invalid support tier");
  }
  return {
    id,
    name: name.trim(),
    builtin: false,
    transport: "acp",
    executable: executable.trim(),
    arguments: args as string[],
    ...(nativeBinary ? { nativeBinary } : {}),
    envRefs: [...new Set(envRefs as string[])].sort(),
    ...(typeof p.setupUrl === "string" && p.setupUrl.trim() ? { setupUrl: p.setupUrl.trim() } : {}),
    tier,
  };
}

// --- V-04 canonical research graph, verification checks, adversarial reviews, and bindings ---

export type JournalFormat = "segmented" | "per-file";

export const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/, "Expected 64-char hex SHA-256 digest");

export const bindingIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._:/-]{0,127}$/, "Invalid bindingId format");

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

export type GraphNodeKind =
  | "project"
  | "question"
  | "hypothesis"
  | "claim"
  | "evidence"
  | "dataset"
  | "experiment"
  | "run"
  | "attempt"
  | "artifact"
  | "derivation"
  | "check"
  | "review"
  | "objection"
  | "binding"
  | "publication"
  | "citation"
  | "dead_end"
  | "manuscript_fragment";

export const GRAPH_NODE_KINDS: readonly GraphNodeKind[] = [
  "project",
  "question",
  "hypothesis",
  "claim",
  "evidence",
  "dataset",
  "experiment",
  "run",
  "attempt",
  "artifact",
  "derivation",
  "check",
  "review",
  "objection",
  "binding",
  "publication",
  "citation",
  "dead_end",
  "manuscript_fragment",
];

export type GraphEdgeKind =
  | "derivedFrom"
  | "supports"
  | "contradicts"
  | "verifies"
  | "producedBy"
  | "binds"
  | "targets"
  | "supersedes"
  | "raisesObjection"
  | "resolvedBy"
  | "consumed"
  | "produced"
  | "dependsOn"
  | "cites"
  | "reviews"
  | "branchedFrom"
  | "historicalReference"
  | "binds_manuscript";

export const GRAPH_EDGE_KINDS: readonly GraphEdgeKind[] = [
  "derivedFrom",
  "supports",
  "contradicts",
  "verifies",
  "producedBy",
  "binds",
  "targets",
  "supersedes",
  "raisesObjection",
  "resolvedBy",
  "consumed",
  "produced",
  "dependsOn",
  "cites",
  "reviews",
  "branchedFrom",
  "historicalReference",
  "binds_manuscript",
];

export type StaleExplanation = {
  nodeId: string;
  reason: string;
  rootCauseNodeId: string;
  rootCauseSeq: number;
  edgePath: Array<{ from: string; to: string; kind: GraphEdgeKind }>;
  markedAtSeq: number;
};

export type GraphNode = {
  id: string;
  kind: GraphNodeKind;
  label: string;
  status?: string;
  freshness?: "current" | "stale" | "unknown";
  digest?: string;
  createdSeq: number;
  updatedSeq: number;
  data: Record<string, unknown>;
};

export type GraphEdge = {
  id: string;
  kind: GraphEdgeKind;
  from: string;
  to: string;
  createdSeq: number;
  data?: Record<string, unknown>;
};

export type BindingRevision = {
  seq: number;
  eventId: string;
  requestId: string;
  candidate: string;
  target: string;
  previousAccepted: string | null;
  actor: string | null;
};

export type BindingState = {
  bindingId: string;
  label: string;
  target: string;
  accepted: string | null;
  revisions: BindingRevision[];
  decisions: Record<string, Decision>;
  reviews: Record<string, Receipt>;
};

export type GraphSnapshot = {
  projectId: string;
  sequence: number;
  target: string;
  bindings: BindingState[];
  nodes: GraphNode[];
  edges: GraphEdge[];
};

export type VerificationEngine = "cas" | "ode" | "units" | "script" | "metrology" | "lean" | "ml" | "custom";

export const verificationCheckSchema = z.object({
  checkId: z.string().trim().min(1).max(256),
  targetAttempt: z.string().trim().min(1).max(256),
  artifactId: z.string().trim().min(1).max(256).optional(),
  bindingId: bindingIdSchema.default(bindingId),
  name: z.string().trim().min(1).max(256),
  engine: z.enum(["cas", "ode", "units", "script", "metrology", "lean", "ml", "custom"]),
  criterion: z.string().trim().min(1).max(1024),
  observed: z.union([z.number().finite(), z.string().max(1024)]),
  expected: z.union([z.number().finite(), z.string().max(1024)]).optional(),
  tolerance: z.number().finite().nonnegative().optional(),
  unit: z.string().max(128).optional(),
  passed: z.boolean(),
  blocking: z.boolean().default(true),
  sourceDigest: sha256Schema,
  envDigest: sha256Schema,
  details: z.record(z.string(), z.unknown()).optional(),
});

export type VerificationCheck = z.infer<typeof verificationCheckSchema>;
/** A check as a client sends it: a field with a default may be left out. */
export type VerificationCheckInput = z.input<typeof verificationCheckSchema>;

/** The versions that a computed result depends on. A receipt records them as `environmentDigest`. */
export type ScienceEnvironment = { python: string; sympy: string; scipy: string; numpy: string; pint: string };

export const SYMBOL_ASSUMPTIONS = ["real", "positive", "nonnegative", "integer", "complex"] as const;
export type SymbolAssumption = (typeof SYMBOL_ASSUMPTIONS)[number];

export type OscillatorCasResult = {
  passed: boolean;
  residual: number;
  formulaLatex: string;
  period: number;
  omega: number;
  criterion: string;
};

/** The mode "oscillator" of `science.units.check`: the dimension of the period, and the length unit of the trajectory. */
export type OscillatorUnitsResult = {
  passed: boolean;
  /** Null if the units of mass and stiffness give no time. */
  period: number | null;
  periodUnit: string;
  periodDimensionality: string;
  trajectoryUnit: string;
  expectedLengthUnit: string;
  /** One trajectory unit in the expected one: 1 if they agree, null if they are not both lengths. */
  scaleFactor: number | null;
  /** Null if the check passed. */
  error: string | null;
};

/** The mode "convert". If it failed there is an `error` and both dimensions, else the other fields. */
export type UnitConversionResult = {
  passed: boolean;
  value?: number;
  unit?: string;
  dimensionality?: string;
  error?: string;
  fromDimensionality?: string;
  toDimensionality?: string;
};

export type UnitsCheckResult = { passed: boolean } & Partial<OscillatorUnitsResult> &
  Omit<UnitConversionResult, "error">;

export type IdentityCasResult = {
  passed: boolean;
  status: "passed" | "failed" | "inconclusive";
  assumptions: Record<string, string>;
  lhs: string;
  rhs: string;
  simplifiedDiff: string;
  lhsLatex: string;
  rhsLatex: string;
};

export const UNCERTAINTY_DISTRIBUTIONS = ["normal", "uniform", "triangular", "student_t"] as const;

export type UncertaintyReport = {
  formula: string;
  formulaLatex: string;
  value: number;
  unit: string | null;
  temperatureSemantics?: "absolute" | "interval" | null;
  uncertaintyGUM: number;
  expandedUncertaintyGUM: number;
  coverageFactor: number;
  effectiveDof: number | null;
  coverageProbability: number;
  uncertaintyMC: number;
  mcMean: number;
  mcMedian: number;
  intervalLow: number;
  intervalHigh: number;
  asymmetric: boolean;
  nearZero: boolean;
  absDiffMean: number;
  absDiffStd: number;
  relDiffPct: number | null;
  gumMcConsistent: boolean;
  convergence: {
    samples: number;
    seed: number;
    halfMeanDiff: number;
    halfStdDiff: number;
    converged: boolean;
  };
  budget: Array<{
    name: string;
    value: number;
    uncertainty: number;
    unit: string | null;
    type: string;
    dof: number | null;
    distribution: string;
    sensitivity: number;
    varianceContribution: number;
    sharePct: number;
  }>;
};

export const CALIBRATION_MODELS = ["linear", "quadratic", "power", "exponential"] as const;

export type CalibrationFitResult = {
  model: string;
  parameters: Record<string, number>;
  uncertainties: Record<string, number>;
  covarianceMatrix: number[][];
  chi2: number;
  dof: number;
  reducedChi2: number | null;
  r2: number;
  residuals: number[];
  series: {
    x: number[];
    y: number[];
    sigmaY: number[] | null;
    yFit: number[];
    residuals: number[];
  };
  svg: string;
};

export type UnitAuditResult = {
  passed: boolean;
  errorCount: number;
  warningCount: number;
  findings: Array<{
    severity: "error" | "warning";
    code: string;
    line: number;
    message: string;
    explanation: string;
  }>;
};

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

export type ComparisonAttemptSide = {
  attemptId: string;
  bindingId: string;
  freshness: "current" | "stale" | "unknown";
  review: Decision | "pending" | null;
  published: boolean;
  eligibleForAcceptance: boolean;
  blockingReasons: string[];

  primaryValue?: number | null;
  primaryUnit?: string | null;
  primaryLabel?: string;
  manifestSchema?: 2;
  artifactDigest?: string;
  inputRevision?: string;
  sourceDigest?: string;
  environmentDigest?: string;
  checks: Array<{
    name: string;
    engine: string;
    criterion: string;
    observed: number | string;
    passed: boolean;
    blocking: boolean;
  }>;
  openObjections: ReviewObjection[];
};

// Stale results may still be compared for diagnosis. Blocking objections and
// failed checks apply equally to the compact inspector and cross-project reports.
export function comparisonBlocker(sides: readonly (ComparisonAttemptSide | null)[]) {
  if (sides.some(side => side?.openObjections.length)) return "open_blocking_objections";
  if (sides.some(side => side && (!side.checks.length || side.checks.some(c => c.blocking && !c.passed))))
    return "failed_checks";
  return undefined;
}

export type ComparisonReport = {
  projectId: string;
  bindingId: string;
  currentTarget: string;
  acceptedAttempt: string | null;
  left: ComparisonAttemptSide;
  right: ComparisonAttemptSide;

  primaryDelta?: number | null;
  primaryRatio?: number | null;
  primaryUnit?: string | null;
  unitsCompatible?: boolean;
  primaryComparison?: QuantityComparison;
  scalarDiffs?: QuantityComparison[];
  inputDiff: Array<{ key: string; left: unknown; right: unknown }>;
};
export type QuantityComparison = {
  leftId?: string;
  rightId?: string;
  reason?: string;
  convertedRight?: number;
  deltaUnit?: string;
  convertedGUM?: number;
  convertedMC?: number;
  convertedInterval?: number[];
  intervalsOverlap?: boolean;
  leftTemperature?: string;
  rightTemperature?: string;
  primary?: boolean;

  artifactId: string;
  label: string;
  leftValue: number | null;
  rightValue: number | null;
  leftUnit: string | null;
  rightUnit: string | null;
  delta: number | null;
  ratio: number | null;
  unitsCompatible: boolean;
};

export type LineageChain = {
  projectId: string;
  startNodeId: string;
  hops: number;
  bindingId: string | null;
  attemptId: string | null;
  artifactDigest: string | null;
  inputRevision: string | null;
  sourceDigest: string | null;
  environmentDigest: string | null;
  published: boolean;
  freshness: "current" | "stale" | "unknown";
  checks: Array<{
    name: string;
    engine: string;
    criterion: string;
    observed: number | string;
    passed: boolean;
    blocking: boolean;
    sourceDigest?: string;
  }>;
  reviews: AdversarialReview[];
  objections: ReviewObjection[];
  receipt: Receipt | null;
  nodes: GraphNode[];
  edges: GraphEdge[];
};

// --- V-05 workspace inspection, interactive terminal, and client outbox types ---

export type WorkspaceFileEntry = {
  path: string;
  name: string;
  kind: "file" | "dir";
  sizeBytes?: number;
};

export type WorkspaceFileContent = {
  /** As the client sent it, with forward slashes. */
  path: string;
  content: string;
  /** Of the whole file, like the digest, also when the content is cut off. */
  sizeBytes: number;
  digest: string;
  truncated: boolean;
};

export type WorkspaceGitStatus = {
  isGitRepo: boolean;
  branch: string | null;
  entries: Array<{ status: string; path: string }>;
  /** Set when git was not run because its hardening could not be guaranteed (#51), e.g. "git>=2.31 required". */
  gitUnavailable?: string;
};

export type WorkspaceDiffResult = {
  isGitRepo: boolean;
  diff: string;
  untracked: string[];
  /** See {@link WorkspaceGitStatus.gitUnavailable}. */
  gitUnavailable?: string;
};

export type TerminalSessionInfo = {
  terminalId: string;
  projectId: string;
  cwd: string;
  shell: string;
  pid: number;
  cols: number;
  rows: number;
  ptyGeneration: number;
  backend: "node-pty";
  state: "running" | "exited";
  exitCode: number | null;
};

/** What a terminal has shown until the event with this `seq`. */
export type TerminalReplay = {
  buffer: string;
  seq: number;
  ptyGeneration: number;
  cols: number;
  rows: number;
  isReplay: true;
};

export type TerminalDataEvent = {
  terminalId: string;
  projectId: string;
  stream: "stdout" | "stderr" | "system";
  data: string;
  seq: number;
  ptyGeneration: number;
  isReplay?: boolean;
};

export type ClientOutboxEntry = {
  projectId: string;
  requestId: string;
  bindingId: string;
  candidate: string;
  decision: Decision;
  expectedTarget: string;
  expectedAccepted: string | null;
  reason?: string;
  createdAt: string;
};

export type DiscoveredModel = {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  reasoningEfforts?: string[];
  defaultReasoning?: string;
  supportsFast?: boolean;
  contextWindow?: number;
  thinkingVariants?: string[];
};

export type UnavailableModelEntry = {
  id: string;
  reason: string;
  untilMs: number;
};

export type HarnessModelsResult = {
  profileId: string;
  status: "live" | "cache" | "auth_required" | "not_installed" | "default_only" | "timeout";
  models: DiscoveredModel[];
  message?: string;
  resolvedDefaultModel?: string;
  configuredDefaultModel?: string;
  verifiedModels?: string[];
  unavailableModels?: UnavailableModelEntry[];
  defaultModelWarning?: string;
};

export type ThreadTriageBucket = "pinned" | "active" | "working" | "settled" | "archived";

export type ModelProvenance = {
  requestedModel?: string | null;
  resolvedModel?: string | null;
  displayLabel?: string;
  verified: boolean;
  warning?: string;
};

export type ThreadMessageItem = {
  id: string;
  kind: "user" | "assistant" | "cas" | "units" | "review" | "plan";
  title: string;
  body: string;
  titleKey?: string;
  titleParams?: Record<string, string | number>;
  bodyKey?: string;
  bodyParams?: Record<string, string | number>;
  metaKey?: string;
  metaParams?: Record<string, string | number>;
  tex?: string;
  passed?: boolean;
  attemptRefs?: string[];
  meta?: string;
  status?: "thinking" | "streaming" | "done" | "cancelled" | "error";
  startedAt?: number;
  elapsedMs?: number;
  plan?: ProposedPlan;
  errorMessage?: string;
  errorCode?: string;
  retryContext?: { prompt: string; mode: "plan" | "research" | "review" };
  modelProvenance?: ModelProvenance;
  /**
   * Host turn of the card; approvals of this turn are shown with it (UX-02). The message of the user that began the turn
   * has it too: under it the host saves the answer, so also when no window is there any more.
   */
  turnId?: string;
  /** How many characters are missing at the start of `body`, since the host keeps a limited part of the live text. */
  missingChars?: number;
};

/** Two versions of one message. A turn has one message of the user and one answer, whatever their IDs are. */
export const sameThreadItem = (a: ThreadMessageItem, b: ThreadMessageItem) =>
  a.id === b.id || (Boolean(a.turnId) && a.turnId === b.turnId && (a.kind === "user") === (b.kind === "user"));

/**
 * The messages `known` with those of `other` that are named in `changed`. The others in `other` never replace anything, and
 * one that is missing there stays. A new message goes before the next one that both lists have, else to the end.
 */
export function mergeThreadItems(
  known: readonly ThreadMessageItem[],
  other: readonly ThreadMessageItem[],
  changed: readonly string[],
): ThreadMessageItem[] {
  const out = [...known];
  other.forEach((item, i) => {
    // From a client or a file, so it can be anything.
    if (!item || typeof item !== "object" || !changed.includes(item.id)) return;
    const at = out.findIndex(it => sameThreadItem(it, item));
    if (at >= 0) {
      out[at] = item;
      return;
    }
    const next = other.slice(i + 1).find(later => out.some(it => it.id === later.id));
    out.splice(next ? out.findIndex(it => it.id === next.id) : out.length, 0, item);
  });
  return out;
}

export type ResearchThread = {
  threadId: string;
  projectId: string;
  title: string;
  triage: ThreadTriageBucket;
  items: ThreadMessageItem[];
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
};

// --- V-06.1 ResultManifest v2, ReproducibilitySpec, and Epistemic Graph schemas ---

export const executionSpecSchema = z.object({
  engineId: z.enum(SUPPORTED_EXECUTION_ENGINES),
  engineVersion: z.string().trim().min(1).max(128),
  entrypoint: z.string().trim().min(1).max(512),
  sourceDigest: sha256Schema,
  environmentDigest: sha256Schema,
});

export const reproducibilityStatisticalSchema = z.object({
  method: z.enum(SUPPORTED_STATISTICAL_METHODS),
  equivalenceMargin: z.number().finite().positive(),
  confidenceLevel: z.number().finite().gt(0).lt(1),
  runs: z.number().int().min(2).max(MAX_STATISTICAL_RERUN_RUNS),
  allowPartialSamples: z.boolean().default(false),
});

export const reproducibilitySpecSchema = z
  .object({
    criterion: z.enum(["bitwise", "numerical", "statistical", "unavailable"]),
    conditions: z
      .array(z.enum(["deterministic_local", "seeded_stochastic", "hardware_dependent", "external_data_bound"]))
      .min(0),
    atol: z.number().finite().nonnegative().optional(),
    rtol: z.number().finite().nonnegative().optional(),
    statistical: reproducibilityStatisticalSchema.optional(),
    seeds: z.record(z.string(), z.number().int()).default({}),
    knownNondeterminism: z.array(z.string().max(512)).default([]),
    environmentDigest: sha256Schema,
  })
  .refine(v => v.criterion !== "statistical" || v.statistical !== undefined, {
    message: "statistical criterion requires a statistical equivalence specification",
  });

const idText = z.string().trim().min(1).max(256);
const axis = z.strictObject({
  semanticId: idText,
  label: idText,
  unit: idText,
  scale: z.enum(["linear", "log"]).optional(),
});
const samples = z.array(z.number().nullable());
export const scientificPlotSchema = z
  .strictObject({
    schema: z.literal("adept.plot.v1"),
    title: idText,
    xAxis: axis,
    yAxis: axis,
    series: z
      .array(
        z
          .strictObject({
            id: idText,
            label: idText,
            x: z.array(z.number()).min(1),
            y: samples,
            yErr: samples.optional(),
            yLow: samples.optional(),
            yHigh: samples.optional(),
            role: z.enum(["data", "reference", "fit", "residual"]).optional(),
          })
          .refine(
            r =>
              [r.y, r.yErr, r.yLow, r.yHigh].every(v => !v || v.length === r.x.length) &&
              !!r.yLow === !!r.yHigh &&
              !(r.yErr && r.yLow) &&
              !r.yErr?.some(v => v !== null && v < 0) &&
              !r.yLow?.some((v, i) => (v === null ? r.yHigh![i] !== null : r.yHigh![i] === null || v > r.yHigh![i])),
            "Invalid series",
          ),
      )
      .min(1),
  })
  .refine(p => new Set(p.series.map(s => s.id)).size === p.series.length);
const columns = z
  .array(
    z.strictObject({
      id: idText,
      label: idText,
      type: z.enum(["number", "integer", "boolean", "string", "datetime"]),
      unit: idText.optional(),
      nullable: z.boolean(),
      semanticId: idText.optional(),
    }),
  )
  .min(1)
  .refine(c => new Set(c.map(x => x.id)).size === c.length);
const rows = z.array(z.array(z.union([z.number(), z.boolean(), z.string(), z.null()])));
export const scientificTableSchema = z.strictObject({ schema: z.literal("adept.table.v1"), columns, rows }).refine(
  t =>
    t.rows.every(
      r =>
        r.length === t.columns.length &&
        r.every((v, i) => {
          const c = t.columns[i];
          return v === null
            ? c.nullable
            : c.type === "integer"
              ? Number.isSafeInteger(v)
              : c.type === "datetime"
                ? typeof v === "string" && Number.isFinite(Date.parse(v))
                : typeof v === c.type;
        }),
    ),
  "Invalid table cell or width",
);
export type ScientificTablePayload = z.infer<typeof scientificTableSchema>;
export type ScientificPlotPayload = z.infer<typeof scientificPlotSchema>;

const common = {
  artifactSchemaVersion: z.literal(2),
  artifactId: z.string().trim().min(1).max(256),
  semanticId: idText.optional(),
  label: z.string().trim().min(1).max(512),
  role: z.enum(["primary", "supporting", "diagnostic", "input", "figure", "table", "proof"]).optional(),
  bindingId: bindingIdSchema.optional(),
  digest: sha256Schema,
  mediaType: idText.optional(),
  bytes: z.number().int().nonnegative().optional(),
  packaged: z.literal(true).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
};
export const typedArtifactRefSchema = z.discriminatedUnion("kind", [
  z
    .strictObject({
      ...common,
      kind: z.literal("quantity"),
      value: z.number().nullable(),
      missingReason: idText.optional(),
      unit: idText,
      temperatureSemantics: z.enum(["absolute", "interval"]).optional(),
      uncertaintyBudgetDigest: sha256Schema.optional(),
      uncertaintyGUM: z.number().finite().nonnegative().nullable().optional(),
      uncertaintyMC: z.number().finite().nonnegative().nullable().optional(),
      coverageFactor: z.number().finite().positive().nullable().optional(),
      effectiveDof: z.number().finite().positive().nullable().optional(),
      coverageProbability: z.number().finite().gt(0).lt(1).nullable().optional(),
      intervalLow: z.number().finite().nullable().optional(),
      intervalHigh: z.number().finite().nullable().optional(),
      asymmetric: z.boolean().optional(),
      nearZero: z.boolean().optional(),
      relDiffPct: z.number().finite().nonnegative().nullable().optional(),
      method: z.string().max(128).optional(),
    })
    .refine(
      q =>
        (q.value === null) === !!q.missingReason &&
        (q.intervalLow == null ? q.intervalHigh == null : q.intervalHigh != null && q.intervalLow <= q.intervalHigh),
    ),
  z
    .strictObject({
      ...common,
      kind: z.literal("figure"),
      mediaType: z.enum(["image/svg+xml", "image/png", "image/jpeg", "image/webp"]),
      generator: idText.optional(),
      generatorVersion: idText.optional(),
      generatorSourceDigest: sha256Schema.optional(),
      seriesDigest: sha256Schema.optional(),
      xAxis: axis.optional(),
      yAxis: axis.optional(),
      origin: z.enum(["numeric", "image", "historical"]).default("image"),
    })
    .refine(a => a.origin !== "numeric" || !!(a.seriesDigest && a.xAxis && a.yAxis)),
  z
    .strictObject({
      ...common,
      kind: z.literal("table"),
      format: z.enum(["json", "csv", "tsv"]),
      columns,
      rowCount: z.number().int().nonnegative(),
      blocks: z
        .array(
          z.strictObject({
            digest: sha256Schema,
            bytes: z.number().int().positive(),
            rows: z.number().int().positive(),
          }),
        )
        .nonempty()
        .optional(),
      previewRows: rows.optional(),
    })
    .refine(
      a =>
        (!a.blocks || (a.format === "csv" && a.blocks.reduce((sum, b) => sum + b.rows, 0) === a.rowCount)) &&
        (!a.previewRows ||
          (a.previewRows.length <= Math.min(20, a.rowCount) &&
            scientificTableSchema.safeParse({
              schema: "adept.table.v1",
              columns: a.columns,
              rows: a.previewRows,
            }).success)),
    ),
  z
    .strictObject({
      ...common,
      kind: z.literal("proof"),
      theorem: idText,
      toolchain: idText,
      leanVersion: idText,
      sourceDigest: sha256Schema,
      reportDigest: sha256Schema.optional(),
      dependencies: z.array(idText).optional(),
      status: z.enum(["verified", "blocked", "unchecked"]),
      sorryCount: z.number().int().nonnegative(),
      axioms: z.array(idText),
      unapprovedAxioms: z.array(idText),
      usesNativeDecide: z.boolean(),
    })
    .refine(
      a => a.status !== "verified" || (!a.sorryCount && !a.unapprovedAxioms.length && !a.axioms.includes("sorryAx")),
    ),
  z.strictObject({
    ...common,
    kind: z.literal("metrics"),
    modelName: idText,
    backend: idText,
    device: idText,
    seed: z.number().int(),
    scalars: z.record(idText, z.number()),
    hyperparameters: z.record(idText, z.unknown()),
    splitDigest: sha256Schema,
    parameterCount: z.number().int().nonnegative().optional(),
    definitions: z
      .record(
        idText,
        z.strictObject({
          id: idText,
          split: z.enum(["train", "validation", "test"]),
          direction: z.enum(["minimize", "maximize", "neutral"]),
          unit: idText,
          seriesId: idText.optional(),
        }),
      )
      .optional(),
    curvesDigest: sha256Schema.optional(),
  }),
  z
    .strictObject({
      ...common,
      kind: z.literal("dataset_ref"),
      bytes: z.number().int().nonnegative(),
      packaged: z.boolean(),
      dataset: z
        .strictObject({ datasetId: idText, revision: z.number().int().positive(), schemaDigest: sha256Schema })
        .optional(),
      externalUri: z.string().min(1).optional(),
    })
    .refine(a => a.packaged || !!a.externalUri),
  z.strictObject({
    ...common,
    kind: z.literal("custom"),
    mediaType: idText,
    display: z.enum(["json", "text", "markdown", "download"]),
  }),
]);

export const resultManifestV2CheckSchema = z.object({
  checkId: z.string().trim().min(1).max(256).optional(),
  artifactId: z.string().trim().min(1).max(256).optional(),
  name: z.string().trim().min(1).max(256),
  engine: z.string().trim().max(64).optional(),
  criterion: z.string().trim().min(1).max(1024),
  observed: z.union([z.number().finite(), z.string().max(1024)]).nullable(),
  expected: z
    .union([z.number().finite(), z.string().max(1024)])
    .nullable()
    .optional(),
  tolerance: z.number().finite().nonnegative().optional(),
  unit: z.string().max(128).optional(),
  passed: z.boolean(),
  blocking: z.boolean().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export function checkManifestV2ProvenanceInvariants(m: ResultManifestV2): string[] {
  const issues: string[] = [];
  if (m.attempt.source !== m.sourceDigest) {
    issues.push(`attempt.source (${m.attempt.source.slice(0, 12)}) !== sourceDigest (${m.sourceDigest.slice(0, 12)})`);
  }
  if (m.execution && m.execution.sourceDigest !== m.sourceDigest) {
    issues.push(
      `execution.sourceDigest (${m.execution.sourceDigest.slice(0, 12)}) !== sourceDigest (${m.sourceDigest.slice(0, 12)})`,
    );
  }
  if (m.attempt.environment !== m.environmentDigest) {
    issues.push(
      `attempt.environment (${m.attempt.environment.slice(0, 12)}) !== environmentDigest (${m.environmentDigest.slice(0, 12)})`,
    );
  }
  if (m.reproducibility.environmentDigest !== m.environmentDigest) {
    issues.push(
      `reproducibility.environmentDigest (${m.reproducibility.environmentDigest.slice(0, 12)}) !== environmentDigest (${m.environmentDigest.slice(0, 12)})`,
    );
  }
  if (m.execution && m.execution.environmentDigest !== m.environmentDigest) {
    issues.push(
      `execution.environmentDigest (${m.execution.environmentDigest.slice(0, 12)}) !== environmentDigest (${m.environmentDigest.slice(0, 12)})`,
    );
  }
  return issues;
}

export function assertManifestV2ProvenanceInvariants(m: ResultManifestV2): void {
  const issues = checkManifestV2ProvenanceInvariants(m);
  if (issues.length > 0) {
    throw new ServiceError("INVALID_REQUEST", "ResultManifest v2 provenance mismatch: " + issues.join("; "), {
      issues,
    });
  }
}

export const resultManifestV2Schema = z
  .object({
    schema: z.literal(2),
    attempt: z.object({
      attemptId: z.string().trim().min(1).max(256),
      inputRevision: sha256Schema,
      source: sha256Schema,
      environment: sha256Schema,
    }),
    bindingId: bindingIdSchema,
    domain: z.enum(["physics", "engineering", "mathematics", "cs_ml", "general"]).optional(),
    sourceDigest: sha256Schema,
    environmentDigest: sha256Schema,
    inputDigests: z.record(z.string(), sha256Schema),
    artifacts: z.array(typedArtifactRefSchema).min(1),
    primaryArtifactId: idText,
    checks: z.array(resultManifestV2CheckSchema),
    reproducibility: reproducibilitySpecSchema,
    execution: executionSpecSchema.optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((m, ctx) => {
    const issues = checkManifestV2ProvenanceInvariants(m as ResultManifestV2);
    if (
      m.reproducibility.criterion === "unavailable"
        ? !m.metadata?.originalManifest || m.execution
        : !m.execution || !m.reproducibility.conditions.length
    )
      issues.push("Invalid reproduction metadata");
    if (m.artifacts.some(a => a.artifactId === m.primaryArtifactId && a.packaged === false))
      issues.push("Primary artifact must be packaged");
    const ids = new Set(m.artifacts.map(a => a.artifactId));
    if (
      ids.size !== m.artifacts.length ||
      !ids.has(m.primaryArtifactId) ||
      m.artifacts.some(a => a.role === "primary" && a.artifactId !== m.primaryArtifactId) ||
      m.checks.some(c => c.artifactId && !ids.has(c.artifactId))
    )
      issues.push("Invalid artifact references");
    for (const msg of issues) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: msg,
      });
    }
  });

export const epistemicNodeRecordSchema = z.object({
  nodeId: z.string().trim().min(1).max(256),
  kind: z.enum([
    "question",
    "hypothesis",
    "claim",
    "evidence",
    "dataset",
    "experiment",
    "derivation",
    "citation",
    "dead_end",
    "manuscript_fragment",
    "publication",
  ]),
  label: z.string().trim().min(1).max(512),
  status: z.string().max(128).optional(),
  freshness: z.enum(["current", "stale", "unknown"]).optional(),
  digest: sha256Schema.optional(),
  data: z.record(z.string(), z.unknown()).default({}),
  edges: z
    .array(
      z.object({
        kind: z.enum([
          "derivedFrom",
          "supports",
          "contradicts",
          "verifies",
          "producedBy",
          "binds",
          "targets",
          "supersedes",
          "raisesObjection",
          "resolvedBy",
          "consumed",
          "produced",
          "dependsOn",
          "cites",
          "reviews",
          "branchedFrom",
          "historicalReference",
          "binds_manuscript",
        ]),
        targetId: z.string().trim().min(1).max(256),
        direction: z.enum(["outgoing", "incoming"]).default("outgoing"),
        data: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .default([]),
});

export type EpistemicNodeRecord = z.infer<typeof epistemicNodeRecordSchema>;

export const reproducibilityVerificationSchema = z.object({
  verificationId: z.string().trim().min(1).max(256),
  attemptId: z.string().trim().min(1).max(256),
  criterion: z.enum(["bitwise", "numerical", "statistical"]),
  passed: z.boolean(),
  runsRequested: z.number().int().min(1).optional(),
  runsExecuted: z.number().int().min(0),
  runsValid: z.number().int().min(0).optional(),
  runsFailed: z.number().int().min(0).optional(),
  method: z.enum(SUPPORTED_STATISTICAL_METHODS).optional(),
  pValue: z.number().finite().nullable().optional(),
  ciLow: z.number().finite().nullable().optional(),
  ciHigh: z.number().finite().nullable().optional(),
  environmentMatched: z.boolean().optional(),
  expectedEnvironmentDigest: sha256Schema.optional(),
  observedEnvironmentDigest: sha256Schema.optional(),
  sandboxDriver: z.string().max(64).optional(),
  observedValue: z.number().finite().nullable().optional(),
  originalValue: z.number().finite().nullable().optional(),
  maxAbsDiff: z.number().finite().nonnegative().nullable().optional(),
  maxRelDiff: z.number().finite().nonnegative().nullable().optional(),
  observedDigest: sha256Schema.optional(),
  originalDigest: sha256Schema.optional(),
  details: z.string().max(2048),
  verifiedAt: z.string().max(128),
});

export type ReproducibilityVerification = z.infer<typeof reproducibilityVerificationSchema>;

// --- V-06.2 OS Keychain, HostConfig, Permission Policies & Diagnostics ---

export const ENV_REF_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** The message never repeats the input: it may be a secret that was entered in place of the name. */
export function validateEnvRef(envRef: unknown): string {
  if (typeof envRef !== "string" || !ENV_REF_RE.test(envRef)) {
    throw new ServiceError(
      "INVALID_REQUEST",
      "envRef must be the name of an environment variable: 1-128 letters, digits and underscores, not starting with a digit",
    );
  }
  return envRef;
}

export type KeychainBackendKind =
  "windows-credman" | "macos-keychain" | "linux-secret-service" | "memory-test" | "none";

export type AuthSourceKind = "keychain" | "env" | "vendor-cli" | "none";

export type KeychainRefStatus = {
  envRef: string;
  inKeychain: boolean;
  inEnv: boolean;
  activeSource: AuthSourceKind;
  assignedProfiles: string[];
};

export type KeychainStatus = {
  available: boolean;
  backend: KeychainBackendKind;
  reason?: string;
  refs: KeychainRefStatus[];
};

export type ConformanceCheckResult = { check: string; passed: boolean; detail: string };

/** The result of a protocol test, by default of a mock agent. It says nothing about the real one. */
export type ConformanceSuiteReport = {
  profileId: string;
  transport: string;
  passed: boolean;
  checks: ConformanceCheckResult[];
};

export type HarnessDiagnosticRecord = {
  profileId: string;
  cliVersion: string | null;
  executablePath: string | null;
  executableDigest: string | null;
  transport: string | null;
  accountKey: string;
  conformancePassed?: boolean;
  conformanceChecks?: ConformanceCheckResult[];
  conformanceAt?: string;
  liveVerified?: boolean;
  liveModel?: string | null;
  liveError?: string | null;
  liveAt?: string;
  lastLiveTurnAt?: string;
  lastLiveTurnModel?: string | null;
  stale?: boolean;
  staleReason?: string;
};

export const profileCredentialGrantSchema = z.object({
  envRefs: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)).default([]),
  /** Null when the program was not checked, as in an older version for one over 64 MB. Such a grant gives no key. */
  executableDigest: sha256Schema.nullable().default(null),
  /** Null in a grant from before the arguments counted. Such a grant gives no key: nobody knows what was approved. */
  argumentsDigest: sha256Schema.nullable().default(null),
  grantedAt: z.string().max(128),
});

export type ProfileCredentialGrant = z.infer<typeof profileCredentialGrantSchema>;

/**
 * Why a custom agent does not get its keys: they were not approved, it names a key that was not approved, its program or
 * its arguments are others than the approved ones, or the approval does not say for which program or arguments it was.
 * With "executable-unchecked" no approval helps: the program is missing, cannot be read or is too big for a digest.
 */
export type CredentialGrantProblem =
  "missing" | "keys" | "executable" | "executable-unknown" | "executable-unchecked" | "arguments" | "arguments-unknown";

/** What the host says about the keys of a custom agent. An approval gives the two digests back as they are here. */
export type CredentialGrantCheck = {
  /** Null when the agent gets its keys. */
  problem: CredentialGrantProblem | null;
  /** What is started with the keys, to show it to the user who approves it. */
  executable: string;
  arguments: string[];
  executableDigest: string | null;
  argumentsDigest: string;
};

export const profileModelDefaultSchema = z.object({
  defaultModel: z.string().max(256).nullable().optional(),
  defaultReasoning: z.enum(["low", "medium", "high", "extra_high", "max"]).optional(),
  enabled: z.boolean().optional(),
});

export type ProfileModelDefault = z.infer<typeof profileModelDefaultSchema>;

export const hostConfigMetadataSchema = z.object({
  schemaVersion: z.number().int().min(1).default(1),
  revision: z.number().int().min(0).default(0),
  updatedAt: z.string().max(128),
  migratedFromLocalStorageAt: z.string().max(128).nullable().optional(),
});

export type HostConfigMetadata = z.infer<typeof hostConfigMetadataSchema>;

export const hostConfigSchema = z.object({
  meta: hostConfigMetadataSchema,
  reviewerHarness: z.string().trim().min(1).max(128).default("kimi"),
  reviewerModelPin: z.string().trim().max(256).nullable().default(null),
  // Decision B: "full" is strictly forbidden as defaultPermissionMode
  defaultPermissionMode: z.enum(["supervised", "auto-edit", "auto"]).default("supervised"),
  // Decision B: initial ceiling defaults strictly to "supervised"
  maxPermissionCeiling: z.enum(["supervised", "auto-edit", "auto", "full"]).default("supervised"),
  requirePlanGateForMutating: z.boolean().default(true),
  // Decision B: automatic fallback to verified model is off by default
  allowFallbackToVerifiedModel: z.boolean().default(false),
  preferredHarness: z.string().trim().min(1).max(128).default("codex"),
  profileModelDefaults: z.record(z.string(), profileModelDefaultSchema).default({}),
  profileCredentialGrants: z.record(z.string(), profileCredentialGrantSchema).default({}),
  languages: z
    .object({
      ui: z.enum(["en", "ru"]).default("en"),
      agent: z.enum(["en", "ru"]).default("en"),
      manuscript: z.enum(["en", "ru"]).default("en"),
    })
    .default({ ui: "en", agent: "en", manuscript: "en" }),
});

export type HostConfig = z.infer<typeof hostConfigSchema>;

/** What `host.config.update` changes. Models and grants are added to the saved ones or replace them, by agent. */
export type HostConfigPatch = {
  reviewerHarness?: string;
  reviewerModelPin?: string | null;
  defaultPermissionMode?: "supervised" | "auto-edit" | "auto";
  maxPermissionCeiling?: PermissionMode;
  requirePlanGateForMutating?: boolean;
  allowFallbackToVerifiedModel?: boolean;
  preferredHarness?: string;
  profileModelDefaults?: Record<string, ProfileModelDefault>;
  profileCredentialGrants?: Record<string, ProfileCredentialGrant>;
  languages?: Partial<HostConfig["languages"]>;
};

/**
 * Why the host started with the default settings although there was a `host-config.json`: it was invalid and is kept as
 * `file`, or `file` could not be read or moved aside, and then nothing is saved until the host restarts. `error` is the
 * code of the system error. Never holds anything from the content of the file, which may contain a secret.
 */
export type HostConfigProblem =
  { kind: "moved"; file: string } | { kind: "unreadable" | "unmovable"; file: string; error: string };

export type HostConfigSubscribeResult = {
  streamId: string;
  config: HostConfig;
  configProblem?: HostConfigProblem;
};

export function defaultHostConfig(now = new Date().toISOString()): HostConfig {
  return {
    meta: {
      schemaVersion: 1,
      revision: 0,
      updatedAt: now,
      migratedFromLocalStorageAt: null,
    },
    reviewerHarness: "kimi",
    reviewerModelPin: null,
    defaultPermissionMode: "supervised",
    maxPermissionCeiling: "supervised",
    requirePlanGateForMutating: true,
    allowFallbackToVerifiedModel: false,
    preferredHarness: "codex",
    profileModelDefaults: {},
    profileCredentialGrants: {},
    languages: {
      ui: "en",
      agent: "en",
      manuscript: "en",
    },
  };
}

/**
 * Host-owned project registry (`<hostDir>/projects.json`, FUN-03). It is kept apart from `host-config.json`
 * so that opening or closing a project never bumps the policy revision, and a broken list never resets policy.
 */
export const MAX_REGISTRY_OPEN_PROJECTS = 32;
export const MAX_RECENT_PROJECTS = 20;
/** The same three samples as host.sample.open and its progress frames (UX-01). */
export const sampleProjectKindSchema = sampleKindSchema;
export type SampleProjectKind = z.infer<typeof sampleProjectKindSchema>;

const registryProjectIdSchema = z.string().regex(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
const registryRootSchema = z.string().min(1).max(4096);
const registryTimeSchema = z.string().max(128);

export const hostProjectRegistryOpenEntrySchema = z.object({
  root: registryRootSchema,
  projectId: registryProjectIdSchema,
  openedAt: registryTimeSchema,
});
export type HostProjectRegistryOpenEntry = z.infer<typeof hostProjectRegistryOpenEntrySchema>;

export const hostProjectRegistryRecentEntrySchema = z.object({
  root: registryRootSchema,
  projectId: registryProjectIdSchema,
  lastOpenedAt: registryTimeSchema,
  closedAt: registryTimeSchema.optional(),
  sampleKind: sampleProjectKindSchema.optional(),
});
export type HostProjectRegistryRecentEntry = z.infer<typeof hostProjectRegistryRecentEntrySchema>;

export const hostProjectRegistrySchema = z.object({
  schema: z.literal(1),
  open: z.array(hostProjectRegistryOpenEntrySchema).max(MAX_REGISTRY_OPEN_PROJECTS),
  recent: z.array(hostProjectRegistryRecentEntrySchema).max(MAX_RECENT_PROJECTS),
});
export type HostProjectRegistry = z.infer<typeof hostProjectRegistrySchema>;

/** One `recent[]` row of `host.projects.list`. */
export type HostRecentProject = HostProjectRegistryRecentEntry & {
  /** The project can be opened again: it is open, or its `.adept/project.json` holds the remembered `projectId` (samples are checked the same way). */
  available: boolean;
  isOpen: boolean;
};

/** A remembered project that the host did not reopen at startup. */
export type HostRestoreSkip = {
  root: string;
  projectId: string;
  code: FailureCode;
  message: string;
  /** `details` of the failure, if it has any. */
  details?: unknown;
};

/** `restore` in `host.projects.list`: `at` is null when this host did not run a restore. */
export type HostRestoreReport = { at: string | null; skipped: HostRestoreSkip[] };

export type DatasetColumn = ScientificTablePayload["columns"][number];
export type DatasetRevision = {
  datasetId: string;
  revision: number;
  digest: string;
  schemaDigest: string;
  columns: DatasetColumn[];
  rowCount: number;
  bytes: number;
  packaged: boolean;
};
/** A dataset revision, as the journal has it. `options` and the texts are what the import sent. */
export type DatasetDescriptor = DatasetRevision & {
  label: string;
  author: string;
  source: string;
  method: string;
  license: string;
  createdAt: string;
  options: Record<string, unknown>;
  validated: boolean;
};
export type TableSourceRef =
  | Pick<DatasetRevision, "datasetId" | "revision" | "digest">
  | { attemptId: string; artifactId: string; digest: string };
export type TableQuery = {
  source: TableSourceRef;
  rowRange?: [number, number];
  xRange?: [number, number];
  offset?: number;
  columns?: string[];
  filters?: { id: string; op: string; value?: string | number }[];
  sort?: { id: string; desc: boolean }[];
  search?: string;
};
/** The first cell of a row is its number. */
export type TablePage = { offset: number; total: number; rows: ScientificTablePayload["rows"] };
/** By column. Only columns of numbers have an entry. */
export type TableStatistics = Record<string, Record<string, number | null>>;
export type PlotSpecification = TableQuery & {
  x: string;
  y: string;
  ys?: string[];
  sigma?: string;
  low?: string;
  high?: string;
};
export type PlotViewport = { x: [number, number]; y: [number, number] };
/** Each row is the number of the row and the values of `fields`. */
export type PlotQueryResult = { rows: TablePage["rows"]; fields: string[]; total: number; ranged: boolean };
export type CalibrationSpec = PlotSpecification & { model: "linear" | "quadratic" | "power" | "exponential" };
/** What a fit to a table found. */
export type CalibrationReport = {
  parameters: number[];
  covariance: number[][];
  uncertainty: number[];
  /** The rows that were fitted, of `total` selected ones. */
  n: number;
  total: number;
  dof: number;
  rmse: number;
  r2: number | null;
  /** Null without `sigma`. */
  chi2: number | null;
  reducedChi2: number | null;
  normalization: string | null;
  conditionNumber: number;
  selectionDigest: string;
  algorithm: string;
};
export type FigureExportSpec = {
  profile: "view" | "publication";
  format: "svg" | "png" | "pdf" | "csv";
  width: number;
  height: number;
  dpi: number;
};
/** The state of an operation on the tables of a project. "idle": there was none yet. */
export type DataOperation = {
  state: "idle" | "queued" | "running" | "done" | "cancelled" | "failed";
  id?: string;
  rows?: number;
};

export const publicationEvents = [
  "ManuscriptCreated",
  "ManuscriptRevisionCommitted",
  "ManuscriptArchived",
  "ManuscriptRestored",
  "ManuscriptUpdateProposed",
  "ManuscriptUpdateDecided",
  "CitationRevisionRecorded",
  "CitationReadingConfirmed",
  "PublicationExported",
  "ComparisonSnapshotCreated",
  "ResearchBranchCreated",
  "LibraryAttachmentRegistered",
];
