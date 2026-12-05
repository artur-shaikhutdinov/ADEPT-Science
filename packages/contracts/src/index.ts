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
  | "CANCEL_BLOCKED"
  | "UNAUTHORIZED"
  | "PROTOCOL_UNSUPPORTED"
  | "PROJECT_LOCKED"
  | "PROJECT_NOT_OPEN"
  | "HARNESS_UNAVAILABLE"
  | "CAPABILITY_UNSUPPORTED"
  | "APPROVAL_REQUIRED"
  | "APPROVAL_REVOKED"
  | "MODEL_PIN_VIOLATION";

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
  | { kind: "res"; id: string; ok: true; result: unknown }
  | { kind: "res"; id: string; ok: false; failure: Failure };

export type RpcEvtFrame = {
  kind: "evt";
  streamId: string;
  topic: string;
  seq?: number;
  provisional?: boolean;
  payload: unknown;
};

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
  effectiveTransport: HarnessTransportKind | null;
  capabilities: HarnessCapabilities;
  degradedControls: HarnessDegradedControl[];
  ready: boolean;
};

export type ApprovalDecision = "allow-once" | "allow-session" | "deny" | "revoked";
export type TurnOutcome = "completed" | "cancelled" | "failed";

export type TokenUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
};

export type NormalizedTurnEvent =
  | { type: "session.started"; sessionId: string; profileId: string; model: string | null; permissionMode: PermissionMode }
  | { type: "turn.started"; sessionId: string; turnId: string }
  | { type: "text.delta"; sessionId: string; turnId: string; text: string }
  | { type: "tool.call"; sessionId: string; turnId: string; toolCallId: string; name: string; input?: unknown }
  | { type: "tool.result"; sessionId: string; turnId: string; toolCallId: string; status: string; output?: unknown }
  | { type: "approval.requested"; sessionId: string; turnId: string; approvalId: string; toolName: string; summary: string }
  | { type: "approval.resolved"; sessionId: string; turnId: string; approvalId: string; decision: ApprovalDecision; reason?: string }
  | { type: "usage.reported"; sessionId: string; turnId: string; usage: TokenUsage }
  | { type: "turn.completed"; sessionId: string; turnId: string; outcome: TurnOutcome; text: string; error?: string };

export type InboxItem = {
  id: string;
  kind: "approval" | "review";
  projectId: string;
  projectRoot: string;
  summary: string;
  payload: Record<string, unknown>;
};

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
  if (
    !Array.isArray(envRefs) ||
    envRefs.some(k => typeof k !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
  ) {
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
