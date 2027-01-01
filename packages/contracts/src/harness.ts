import type { PermissionMode } from "./approvals.ts";
import type { AuthSourceKind, CredentialGrantCheck } from "./credentials.ts";
import { ServiceError } from "./failures.ts";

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

/** A session in the journal. */
export type SessionRecord = {
  worktreeId?: string;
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
  /** The chat that the session is for: the one of its start, else of its first turn that has one. Absent for a reviewer. */
  threadId?: string;
  /** What the agent calls its conversation, once it has got a message of the chat. With it the agent can go on later. */
  agentSessionId?: string;
};

/**
 * An agent session ID from an agent or a journal. The project can come from somebody else, and the agent may make a file
 * name of the ID.
 */
export const agentSessionIdOf = (raw: unknown): string | undefined =>
  typeof raw === "string" && /^[\w:-][\w:.-]{0,199}$/.test(raw) && !raw.includes("..") ? raw : undefined;

/** A message between the host and an agent, as the wire log of the session keeps it: without secrets. */
export type WireRecord = {
  seq: number;
  ts: string;
  sessionId: string;
  turnId: string | null;
  direction: "in" | "out";
  packet: unknown;
};

export type McpServerConfig = {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
};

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
