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
  | { schema: 2; projectId: string; eventId: string; actor: string; ts?: string; checksum: string }
);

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
  details?: string;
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
    if (!m || !m.name) continue;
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
  | "MODEL_PIN_VIOLATION"
  | "MODEL_SELECTION_REJECTED"
  | "MODEL_SELECTION_MISMATCH"
  | "CORRUPT_STORE";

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

export type ProposedPlan = {
  planId: string;
  sessionId: string;
  turnId: string;
  title: string;
  summary: string;
  steps: ProposedPlanStep[];
  status: "pending" | "approved" | "rejected";
  createdAt: string;
  decidedAt?: string;
  reason?: string;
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
  | { type: "session.started"; sessionId: string; profileId: string; model: string | null; permissionMode: PermissionMode }
  | { type: "turn.started"; sessionId: string; turnId: string }
  | { type: "text.delta"; sessionId: string; turnId: string; text: string }
  | { type: "tool.call"; sessionId: string; turnId: string; toolCallId: string; name: string; input?: unknown }
  | { type: "tool.result"; sessionId: string; turnId: string; toolCallId: string; status: string; output?: unknown }
  | { type: "diff.updated"; sessionId: string; turnId: string; diff: string; files?: string[] }
  | { type: "plan.proposed"; sessionId: string; turnId: string; plan: ProposedPlan }
  | { type: "turn.queued"; sessionId: string; queueId: string; position: number }
  | { type: "approval.requested"; sessionId: string; turnId: string; approvalId: string; toolName: string; summary: string }
  | { type: "approval.resolved"; sessionId: string; turnId: string; approvalId: string; decision: ApprovalDecision; reason?: string }
  | { type: "usage.reported"; sessionId: string; turnId: string; usage: TokenUsage }
  | { type: "turn.completed"; sessionId: string; turnId: string; outcome: TurnOutcome; text: string; error?: string };

export type InboxItem = {
  id: string;
  kind: "approval" | "review" | "objection";
  projectId: string;
  projectRoot: string;
  summary: string;
  summaryKey?: string;
  summaryParams?: Record<string, string | number>;
  priority?: "critical" | "high" | "normal";
  createdAt?: string;
  consequenceKey?: string;
  consequenceParams?: Record<string, string | number>;
  targetTab?: "evidence" | "graph";
  targetAttemptId?: string;
  targetThreadId?: string;
  targetObjectId?: string;
  sourceEventSeq?: number;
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

// --- V-04 canonical research graph, verification checks, adversarial reviews, and bindings ---

export type JournalFormat = "segmented" | "per-file";

export const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/, "Expected 64-char hex SHA-256 digest");

export const bindingIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._:/-]{0,127}$/, "Invalid bindingId format");

export const bindingReviewCommandSchema = z
  .object({
    projectId: z.string().trim().min(1).max(512),
    requestId: z.string().trim().min(1).max(512),
    bindingId: bindingIdSchema.default(bindingId),
    candidate: z.string().trim().min(1).max(512),
    decision: z.enum(["Accepted", "Rejected"]),
    expectedAccepted: z.string().trim().min(1).max(512).nullable(),
    expectedTarget: z.string().trim().min(1).max(512),
    reason: z.string().max(2048).optional(),
  })
  .strict()
  .refine(
    v => v.reason === undefined || v.decision === "Rejected",
    { message: "reason is only allowed for Rejected decisions" },
  );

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
  | "publication";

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
  | "resolvedBy";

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
];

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

export type VerificationEngine = "cas" | "ode" | "units" | "script" | "custom";

export const verificationCheckSchema = z.object({
  checkId: z.string().trim().min(1).max(256),
  targetAttempt: z.string().trim().min(1).max(256),
  bindingId: bindingIdSchema.default(bindingId),
  name: z.string().trim().min(1).max(256),
  engine: z.enum(["cas", "ode", "units", "script", "custom"]),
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
  period?: number;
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

export type ComparisonReport = {
  projectId: string;
  bindingId: string;
  currentTarget: string;
  acceptedAttempt: string | null;
  left: ComparisonAttemptSide;
  right: ComparisonAttemptSide;
  periodDelta: number | null;
  periodRatio: number | null;
  inputDiff: Array<{ key: string; left: unknown; right: unknown }>;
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

export type WorkspaceGitStatus = {
  isGitRepo: boolean;
  branch: string | null;
  entries: Array<{ status: string; path: string }>;
};

export type WorkspaceDiffResult = {
  isGitRepo: boolean;
  diff: string;
  untracked: string[];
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
};

export type UnavailableModelEntry = {
  id: string;
  reason: string;
  untilMs: number;
};

export type HarnessModelsResult = {
  profileId: string;
  status: "live" | "cache" | "auth_required" | "not_installed" | "default_only";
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
};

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

