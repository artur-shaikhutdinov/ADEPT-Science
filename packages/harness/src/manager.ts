import { scienceAccess, revokeScienceAccess } from "./mcp-access.ts";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  agentSessionIdOf,
  canonical,
  DEFAULT_PERMISSION_MODE,
  digest,
  logFailure,
  PERMISSION_RANK,
  ServiceError,
  validatePermissionMode,
  type ApprovalDecision,
  type ClientApprovalDecision,
  type ApprovalHistoryItem,
  type AutomaticApproval,
  type CredentialGrantProblem,
  type EventRecord,
  type HarnessModelsResult,
  type HarnessProfile,
  type HostConfig,
  type NormalizedTurnEvent,
  type PermissionMode,
  type PlanApprovalScope,
  type PlanStepInput,
  type ProposedPlan,
  type ProposedPlanRevision,
  type ProposedPlanStep,
  type QueuedTurnItem,
  type RpcResultOf,
  type RunningTurn,
  type ThreadLease,
  type ToolKind,
  type TurnOutcome,
  type TurnUnqueueResult,
  type WireRecord,
} from "../../contracts/src/index.ts";
import { enforcePermissionCeiling, type SessionRecord } from "../../domain/src/index.ts";
import type { Project } from "../../storage/src/index.ts";
import { ProfileStore } from "./catalog.ts";
import { checkCredentialGrant } from "./credential-grant.ts";
import type { KeychainBackend } from "./keychain.ts";
import { isModelNotFoundError, ModelHealthStore, resolveCodexAccountKey } from "./model-health.ts";
import { parseAcpSessionModels, readCodexConfiguredDefault } from "./models.ts";
import { computeExecutableDigest, probeHarnessProfile, resolveExecutable, type ProbeEnv } from "./probe.ts";
import { createReviewFolder, withoutProjectPath, type AgentFolder } from "./review-folder.ts";
import { scrubString, scrubWireValue, StreamingSecretScrubber } from "./scrub.ts";
import { limitWireFolder, limitWireLog, olderWireLog, wireLogOf } from "./wire-log.ts";
import { AcpTransport } from "./transports/acp.ts";
import { CodexAppServerTransport } from "./transports/codex.ts";
import { StreamJsonTransport } from "./transports/stream-json.ts";
import type { AgentDecision, ApprovalPromptRequest, HarnessTransportHandle } from "./transports/types.ts";
import { TurnText } from "./turn-text.ts";
import { materializeMcpConfig, materializePlaybook } from "./workspace-assets.ts";

type PendingApproval = {
  approvalId: string;
  sessionId: string;
  turnId: string;
  request: ApprovalPromptRequest;
  /** Whether the Plan Gate would hold this request now. */
  heldByPlanGate: () => boolean;
  resolve: (decision: AgentDecision) => void;
};

type ActiveTurn = {
  turnId: string;
  /** Null if its client named no chat. */
  threadId: string | null;
  mode: EndedTurn["mode"];
  startedAt: number;
  text: TurnText;
};

/** The answer to the client that has asked for a session. */
export type StartedSession = RpcResultOf<"harness.session.start">;

type LiveSession = {
  /** As it was at the start of the session. */
  started: StartedSession;
  hadTurn: boolean;
  threadId?: string;
  readonly boundThreadId?: string;
  parentSessionId: string | null;
  sessionId: string;
  remoteSessionId: string;
  profile: HarnessProfile;
  model: string | null;
  requestedModel: string | null;
  effectiveModel: string | null;
  modelSelectionVerified: boolean;
  modelVerificationReason?: string;
  manualModelPin: boolean;
  accountKey: string;
  cwd: string;
  worktree?: StartSessionInput["worktree"];
  /**
   * What a process of this agent gets if it starts now. Throws APPROVAL_REQUIRED when the agent may not have its keys any
   * more, and HARNESS_UNAVAILABLE when it is switched off.
   */
  agentEnv: () => NodeJS.ProcessEnv;
  transportFactory: (
    overrideModel: string | null,
    strictPin?: boolean,
  ) => Promise<{
    transport: HarnessTransportHandle;
    remoteSessionId: string;
    requestedModel?: string | null;
    resolvedModel?: string | null;
    modelSelectionVerified?: boolean;
    modelVerificationReason?: string;
  }>;
  permissionMode: PermissionMode;
  transport: HarnessTransportHandle;
  wirePath: string;
  wireSeqRef: { seq: number };
  secretValues: string[];
  activeTurnId: string | null;
  activeTurnPromise: Promise<unknown> | null;
  activeTurn: ActiveTurn | null;
  turnQueue: Array<QueuedTurnItem & { input: SendTurnInput & { turnId: string } }>;
  steering: boolean;
  /**
   * Where the user has allowed commands, file changes and tools for the session, as `ApprovalPromptRequest.environment`:
   * undefined stands for the requests that never name a place.
   */
  allowedEnvironments: Set<string | null | undefined>;
  /** The permissions that the user has allowed for the session, as `permissionKeys`. */
  allowedPermissions: Set<string>;
  /** Set once the session is being closed: it takes no more turns. */
  closing?: Promise<void>;
  /** Where a blind reviewer works; deleted with its session. */
  reviewFolder: AgentFolder | null;
  mcpConfigPath: string | null;
  playbookPath: string | null;
};

/**
 * A session ID is the name of its wire log, on every OS, because a project can move to another one: ASCII letters,
 * digits, `-`, `_` and single dots between them. So it has no separator, no `..`, no `:` (a stream of another file on
 * Windows) and no dot or space at its end, which Windows drops.
 */
const SESSION_ID = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const SESSION_ID_MAX = 128;
/** Windows takes these names for devices, also with an extension. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

function assertSessionId(sessionId: unknown): asserts sessionId is string {
  if (
    typeof sessionId !== "string" ||
    sessionId.length > SESSION_ID_MAX ||
    !SESSION_ID.test(sessionId) ||
    WINDOWS_DEVICE.test(sessionId)
  ) {
    throw new ServiceError(
      "INVALID_REQUEST",
      `Invalid sessionId: use at most ${SESSION_ID_MAX} letters, digits, '-', '_' and single dots between them, and no device name of Windows`,
    );
  }
}

export type StartSessionInput = {
  sessionId?: string;
  /** The chat that the session is for. It may get one that it has already. */
  threadId?: string;
  requestId?: string;
  profileId: string;
  model?: string | null;
  permissionMode?: PermissionMode;
  parentSessionId?: string | null;
  cwd?: string;
  worktree?: { id: string; directory: string; validate: () => Promise<void> };
  ownerClientId?: string | null;
  allowUnverifiedAuth?: boolean;
  resumeThreadId?: string;
  scienceMcpPath?: string | null;
  isBlindReview?: boolean;
};

/** A turn of a chat that came by queue or steer and has started, for the one who keeps the chats. */
export type StartedTurn = {
  threadId: string;
  turnId: string;
  /** What the user has written. */
  prompt: string;
  mode: EndedTurn["mode"];
  profile: HarnessProfile;
  permissionMode: PermissionMode;
};

/** A turn of a chat that has ended, for the one who keeps the chats. */
export type EndedTurn = {
  threadId: string;
  mode: "research" | "plan" | "review";
  profile: HarnessProfile;
  startedAt: number;
  result: {
    turnId: string;
    outcome: TurnOutcome;
    text: string;
    /** How many characters are missing before `text`: without a result only the live text is left, and not all of it. */
    textStart?: number;
    error?: string;
    errorCode?: string;
    requestedModel: string | null;
    resolvedModel: string | null;
    modelSelectionVerified?: boolean;
    modelVerificationReason?: string;
    proposedPlan?: ProposedPlan;
  };
};

const BASELINE_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)",
  "USER",
  "USERNAME",
  "LOGNAME",
  "SHELL",
  "TERM",
  "COLORTERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "NODE_ENV",
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "SSH_AUTH_SOCK",
  "CONDA_PREFIX",
  "VIRTUAL_ENV",
  "PYTHONUTF8",
  "PYTHONIOENCODING",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
]);

function isBaselineEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (BASELINE_ENV_KEYS.has(upper)) return true;
  // Allow non-secret test harness control variables used by deterministic mock harnesses
  if (/^MOCK_HARNESS_/i.test(key)) return true;
  return false;
}

/** Off in the settings, an agent gets no new process. One that runs goes on. */
function assertEnabled(profile: HarnessProfile, policy: HostConfig | null) {
  if (policy?.profileModelDefaults?.[profile.id]?.enabled === false) {
    throw new ServiceError("HARNESS_UNAVAILABLE", `Harness '${profile.name}' is disabled in settings`, {
      profileId: profile.id,
      disabled: true,
    });
  }
}

/** Why an agent did not start: what the user can mend in the settings. */
const isForSettings = ({ failure }: ServiceError) =>
  failure.code === "APPROVAL_REQUIRED" ||
  Boolean((failure.details as { disabled?: boolean } | null | undefined)?.disabled);

/** For a client without texts of its own; the window has them in two languages. */
const GRANT_PROBLEMS: Record<CredentialGrantProblem, (ref: string) => string> = {
  missing: ref => `requires explicit credential grant for ${ref}`,
  keys: ref => `requires explicit credential grant for ${ref}`,
  executable: ref => `executable changed; re-approval required for ${ref}`,
  "executable-unknown": ref => `was approved without a check of its executable; re-approval required for ${ref}`,
  "executable-unchecked": ref => `cannot get ${ref}: its executable is missing, cannot be read or is over 256 MB`,
  arguments: ref => `arguments changed; re-approval required for ${ref}`,
  "arguments-unknown": ref => `was approved before its arguments counted; re-approval required for ${ref}`,
};

export function buildHarnessEnv(
  profile: HarnessProfile,
  resolvedBin: string,
  sourceEnv: NodeJS.ProcessEnv,
  keychain?: KeychainBackend | null,
  policy?: HostConfig | null,
): { env: NodeJS.ProcessEnv; secretValues: string[] } {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (isBaselineEnvKey(k)) {
      env[k] = v;
    }
  }

  const secretValues: string[] = [];
  // Not the digest that the probe keeps: this one decides whether the agent gets the keys.
  const asksForGrant = !profile.builtin && policy && profile.envRefs.length > 0;
  const executableDigest = asksForGrant ? computeExecutableDigest(resolvedBin) : null;

  for (const ref of profile.envRefs) {
    let keychainVal: string | null = null;
    if (keychain) {
      try {
        keychainVal = keychain.get(ref);
      } catch (err) {
        // The variable of the same name is used then, or the agent starts without the key and asks for a login.
        logFailure("KEY_NOT_READ", `${ref} was not read from the keychain`, err);
      }
    }
    const envVal = typeof sourceEnv[ref] === "string" && sourceEnv[ref]!.trim().length > 0 ? sourceEnv[ref]! : null;
    const resolvedVal = keychainVal ?? envVal;
    if (!resolvedVal) continue;

    // P0-1: Custom ACP profiles require an explicit credential grant, bound to the program and its arguments
    if (!profile.builtin && policy) {
      const { problem, argumentsDigest } = checkCredentialGrant(profile, executableDigest, policy, [ref]);
      if (problem) {
        throw new ServiceError(
          "APPROVAL_REQUIRED",
          `Custom ACP profile '${profile.id}' ${GRANT_PROBLEMS[problem](ref)}`,
          { profileId: profile.id, envRef: ref, grantProblem: problem, executableDigest, argumentsDigest },
        );
      }
    }

    env[ref] = resolvedVal;
    if (resolvedVal.length >= 4) {
      secretValues.push(resolvedVal);
    }
  }

  if (profile.id === "zcode" && !env.ZCODE_BIN && process.platform === "win32" && env.LOCALAPPDATA) {
    const bundledZcode = path.join(env.LOCALAPPDATA, "Programs", "ZCode", "resources", "glm", "zcode.cjs");
    if (fs.existsSync(bundledZcode)) env.ZCODE_BIN = bundledZcode;
  }

  return { env, secretValues };
}

export type SendTurnInput = {
  sessionId: string;
  turnId?: string;
  requestId?: string;
  threadId?: string;
  taskId?: string;
  prompt: string;
  languageDirective?: string;
  mode?: "research" | "plan" | "review";
  mutating?: boolean;
  approvedPlanId?: string;
  approvedPlanRevision?: number;
  approvedPlanDigest?: string;
  pinnedModel?: string | null;
  /** The client that sends the turn. Nothing depends on it: neither who may answer its approvals nor how long they wait. */
  ownerClientId?: string | null;
  awaitCompletion?: boolean;
};

/** How long an agent may take to end a cancelled turn by itself, and how long a turn may take to end after its agent. */
const TURN_END_LIMIT_MS = 2000;

/** Waits until `work` has ended, well or not, but no longer than `limitMs`. Who has started it gets its error. */
async function ended(work: Promise<unknown>, limitMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work.catch(() => {}), new Promise(resolve => (timer = setTimeout(resolve, limitMs)))]);
  clearTimeout(timer);
}

/** The session ends or the caller has an error of its own, so nobody else would hear that the agent may still run. */
async function closeAgent(transport: HarnessTransportHandle, sessionId: string): Promise<void> {
  try {
    revokeScienceAccess(transport);
    await transport.close();
  } catch (err) {
    logFailure("AGENT_NOT_ENDED", `The agent of session ${sessionId} may still run`, err);
  }
}

/** The only kinds that the Plan Gate lets pass. It holds all others, and requests without a kind. */
const NON_MUTATING_KINDS: ReadonlySet<ToolKind> = new Set(["read", "search", "think"]);

/** The kind comes from the agent, so it is not enough by itself: the name must not speak against it. */
const isKnownNonMutating = (req: { toolName: string; toolKind?: ToolKind }) =>
  req.toolKind !== undefined && NON_MUTATING_KINDS.has(req.toolKind) && !isMutatingToolName(req.toolName);

function isMutatingToolName(toolName: string): boolean {
  return /(write|edit|patch|create|delete|remove|exec|shell|bash|terminal|run|apply_patch|\brm\b|\bmv\b|file_change|command)/i.test(
    toolName,
  );
}

/**
 * The permissions of a request, as text to compare. Writing is reading, too, as the card says. A path counts as it is
 * written: what is below it is another one.
 */
const permissionKeys = (req: ApprovalPromptRequest): string[] =>
  (req.permissions ?? []).flatMap(p => {
    const key = (access: string) => JSON.stringify([req.environment ?? null, access, "path" in p ? p.path : null]);
    return p.access === "write" ? [key("write"), key("read")] : [key(p.access)];
  });

export function canonicalTaskPrompt(raw: string): string {
  return raw.replace(/\r\n/g, "\n").trim();
}

export function computeTaskPromptDigest(raw: string): string {
  return digest(canonical({ taskPrompt: canonicalTaskPrompt(raw) }));
}

export function computePlanDigest(plan: { title: string; summary: string; steps: ProposedPlanStep[] }): string {
  return digest(canonical({ title: plan.title, summary: plan.summary, steps: plan.steps }));
}

export function buildApprovedPlanExecutionPrompt(plan: ProposedPlan): string {
  const rev = plan.revision ?? 1;
  const task = plan.taskPrompt || plan.title;
  const stepLines = plan.steps.map((s, idx) => `${idx + 1}. ${s.description}`).join("\n");
  return [
    `[APPROVED_PLAN_EXECUTION]`,
    `Plan ID: ${plan.planId} (revision ${rev}, digest ${plan.planDigest ?? "unknown"})`,
    `Original Task: ${task}`,
    ``,
    `Approved Steps (execute strictly in order and respect every approved constraint):`,
    stepLines,
    ``,
    `Constraints:`,
    `- Follow the approved revision ${rev} steps above faithfully.`,
    `- Do NOT silently deviate from the approved scope or constraints.`,
    `- If you discover a substantial deviation is required, STOP and propose a revised plan for approval before mutating files.`,
  ].join("\n");
}

function buildProposedPlan(
  projectId: string,
  sessionId: string,
  turnId: string,
  rawTaskPrompt: string,
  responseText: string,
  opts: { threadId?: string; taskId?: string; planId?: string; revision?: number } = {},
): ProposedPlan {
  const canonicalTask = canonicalTaskPrompt(rawTaskPrompt);
  const lines = responseText
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  const stepLines = lines.filter(l => /^(\d+[.)]|[-*])\s+/.test(l));
  const steps = (stepLines.length > 0 ? stepLines : [responseText.slice(0, 240) || canonicalTask.slice(0, 240)]).map(
    (s, idx) => ({
      id: `step-${idx + 1}`,
      description: s.replace(/^(\d+[.)]|[-*])\s+/, "").trim(),
    }),
  );
  const titleLine = lines.find(l => l.startsWith("#"))?.replace(/^#+\s*/, "");
  const title = titleLine || `Proposed plan: ${canonicalTask.slice(0, 64)}`;
  const summary = lines.slice(0, 3).join(" ").slice(0, 320);
  const planDigest = computePlanDigest({ title, summary, steps });
  const taskPromptDigest = computeTaskPromptDigest(canonicalTask);
  const revision = opts.revision ?? 1;
  const createdAt = new Date().toISOString();
  const initialRevision: ProposedPlanRevision = {
    revision,
    title,
    summary,
    steps: steps.map(s => ({ ...s })),
    planDigest,
    createdAt,
  };
  return {
    planId: opts.planId || `plan-${randomUUID().slice(0, 12)}`,
    projectId,
    ...(opts.threadId ? { threadId: opts.threadId } : {}),
    sessionId,
    turnId,
    taskId: opts.taskId || `task-${turnId.slice(0, 12)}`,
    taskPrompt: canonicalTask,
    revision,
    planDigest,
    taskPromptDigest,
    title,
    summary,
    steps,
    revisions: [initialRevision],
    status: "pending",
    createdAt,
  };
}

export class HarnessManager {
  private readonly project: Project;
  private readonly profiles: ProfileStore;
  private readonly probeEnv: ProbeEnv;
  private readonly scienceMcpPath: string | null;
  private readonly modelHealth: ModelHealthStore;
  private readonly keychain: KeychainBackend | null;
  private readonly getPolicy: (() => HostConfig) | null;
  private readonly onModelsDiscovered: ((profile: HarnessProfile, models: HarnessModelsResult) => void) | null;
  private readonly onLiveTurnCompleted:
    ((info: { profileId: string; model: string | null; accountKey: string }) => void) | null;
  private readonly onQueuedTurnStarted: ((turn: StartedTurn) => void) | null;
  private readonly onTurnEnded: ((turn: EndedTurn) => void) | null;
  private readonly wireDir: string;
  private readonly sessions = new Map<string, LiveSession>();
  /** The sessions that are being started for a chat, by chat, agent, model and mode. */
  private readonly startingChats = new Map<string, Promise<StartedSession>>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly plans = new Map<string, ProposedPlan>();
  private readonly leases = new Map<string, Map<string, ThreadLease>>();
  /** The turn and request IDs of messages that the user has taken out of a queue. */
  private readonly removedTurns = new Set<string>();
  private readonly eventListeners = new Set<(ev: NormalizedTurnEvent) => void>();
  private readonly wireListeners = new Set<(rec: WireRecord) => void>();

  constructor(
    project: Project,
    profiles: ProfileStore,
    probeEnv: ProbeEnv = {},
    opts: {
      scienceMcpPath?: string | null;
      modelHealth?: ModelHealthStore;
      keychain?: KeychainBackend | null;
      getPolicy?: () => HostConfig;
      /** With the profile that the session was started with; another one can have its ID by now. */
      onModelsDiscovered?: (profile: HarnessProfile, models: HarnessModelsResult) => void;
      onLiveTurnCompleted?: (info: { profileId: string; model: string | null; accountKey: string }) => void;
      /** After the journal has the start of the turn, and before its agent gets the message. */
      onQueuedTurnStarted?: (turn: StartedTurn) => void;
      /** After the journal has the end of the turn, and before its client gets the answer. */
      onTurnEnded?: (turn: EndedTurn) => void;
    } = {},
  ) {
    this.project = project;
    this.profiles = profiles;
    this.probeEnv = probeEnv;
    this.scienceMcpPath = opts.scienceMcpPath ?? null;
    this.modelHealth = opts.modelHealth ?? new ModelHealthStore(null);
    this.keychain = opts.keychain ?? null;
    this.getPolicy = opts.getPolicy ?? null;
    this.onModelsDiscovered = opts.onModelsDiscovered ?? null;
    this.onLiveTurnCompleted = opts.onLiveTurnCompleted ?? null;
    this.onQueuedTurnStarted = opts.onQueuedTurnStarted ?? null;
    this.onTurnEnded = opts.onTurnEnded ?? null;
    // Made by the first session, after `wireFile` has looked for links on the way.
    this.wireDir = path.join(project.dir, "streams", "harness");
  }

  hasApprovedPlan(sessionId: string): boolean {
    for (const p of this.project.plans.values()) {
      if (p.sessionId === sessionId && p.status === "approved") return true;
    }
    return false;
  }

  private isPlanApprovedForTurn(
    live: LiveSession,
    input: SendTurnInput,
    policy: HostConfig | null,
  ): { ok: true; plan: ProposedPlan } | { ok: false; reason: string } {
    if (policy && PERMISSION_RANK[live.permissionMode] > PERMISSION_RANK[policy.maxPermissionCeiling]) {
      return { ok: false, reason: "Session permission mode exceeds current ceiling" };
    }
    if (!input.approvedPlanId) {
      return { ok: false, reason: "No approvedPlanId provided for mutating task" };
    }
    const plan = this.project.plans.get(input.approvedPlanId);
    if (!plan) {
      return { ok: false, reason: "Unknown approvedPlanId" };
    }
    if (plan.status !== "approved" || !plan.approvalScope) {
      return { ok: false, reason: `Plan ${plan.planId} is not approved (status: ${plan.status})` };
    }
    const scope = plan.approvalScope;
    if (scope.projectId !== this.project.projectId) {
      return { ok: false, reason: "Plan approval belongs to a different project" };
    }
    if (scope.sessionId !== live.sessionId) {
      return { ok: false, reason: "Plan approval belongs to a different session" };
    }
    if ((scope.threadId || input.threadId) && scope.threadId !== input.threadId) {
      return { ok: false, reason: "Plan approval belongs to a different thread" };
    }
    if (!input.taskId || !input.taskId.trim()) {
      return { ok: false, reason: "Missing required taskId for approved plan execution" };
    }
    if (scope.taskId !== input.taskId) {
      return { ok: false, reason: "Plan approval belongs to a different taskId" };
    }
    const incomingTaskDigest = computeTaskPromptDigest(input.prompt);
    if (!scope.taskPromptDigest || !plan.taskPromptDigest) {
      return { ok: false, reason: "Plan approval is missing canonical taskPromptDigest" };
    }
    if (scope.taskPromptDigest !== incomingTaskDigest || plan.taskPromptDigest !== incomingTaskDigest) {
      return { ok: false, reason: "Task prompt content changed after plan approval" };
    }
    const currentRev = plan.revision ?? 1;
    if (scope.revision !== currentRev) {
      return { ok: false, reason: "Plan was revised after approval" };
    }
    if (input.approvedPlanRevision !== undefined && input.approvedPlanRevision !== currentRev) {
      return { ok: false, reason: "Plan revision mismatch" };
    }
    if (!plan.planDigest || scope.planDigest !== plan.planDigest) {
      return { ok: false, reason: "Plan digest changed after approval" };
    }
    if (input.approvedPlanDigest && input.approvedPlanDigest !== plan.planDigest) {
      return { ok: false, reason: "Approved plan digest mismatch" };
    }
    return { ok: true, plan };
  }

  /** Ends all that the user has allowed for the session. */
  private forgetAllowed(live: LiveSession) {
    live.allowedEnvironments.clear();
    live.allowedPermissions.clear();
  }

  /**
   * The live session is lowered first and stays lowered when the journal write fails: the caller goes on with the other
   * sessions. After such a failure the project needs recovery, and its journal may still hold the higher mode.
   */
  private lowerSession(live: LiveSession, mode: PermissionMode) {
    live.permissionMode = mode;
    this.forgetAllowed(live);
    try {
      this.project.commit({
        requestId: `session/${live.sessionId}/lower/${randomUUID()}`,
        type: "SessionPermissionLowered",
        data: { sessionId: live.sessionId, mode, reason: `Permission ceiling lowered to ${mode}` },
      });
    } catch {
      // The next command for this project reports RECOVERY_REQUIRED.
    }
  }

  onPolicyCeilingChanged(newCeiling: PermissionMode): { downgradedSessions: string[]; revokedApprovals: string[] } {
    const downgradedSessions: string[] = [];
    const revokedApprovals: string[] = [];
    for (const live of this.sessions.values()) {
      const needsDowngrade = PERMISSION_RANK[live.permissionMode] > PERMISSION_RANK[newCeiling];
      if (needsDowngrade) {
        this.lowerSession(live, newCeiling);
        downgradedSessions.push(live.sessionId);
        revokedApprovals.push(
          ...this.revokePendingApprovals({ sessionId: live.sessionId }, `Permission ceiling lowered to ${newCeiling}`),
        );
      } else if (newCeiling === "supervised") {
        this.forgetAllowed(live);
      }
    }
    return { downgradedSessions, revokedApprovals };
  }

  /**
   * Called once on project open (after acquiring the writer lock). No live turn exists yet, so any plan still marked
   * `executing` in the journal was interrupted by a hard host crash; transition it to `aborted` (clearing its approval
   * scope) so it is never stuck forever.
   */
  reconcileExecutingPlans(): void {
    for (const plan of this.project.plans.values()) {
      if (plan.status !== "executing") continue;
      this.project.commit({
        requestId: `reconcile/plan/${plan.planId}/rev-${plan.revision ?? 1}/aborted`,
        type: "PlanDecided",
        data: {
          planId: plan.planId,
          decision: "aborted",
          decidedAt: new Date().toISOString(),
          reason: "The host stopped while this plan was executing; review or revise it before running again",
        },
      });
    }
  }

  onEvent(fn: (ev: NormalizedTurnEvent) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  onWire(fn: (rec: WireRecord) => void): () => void {
    this.wireListeners.add(fn);
    return () => this.wireListeners.delete(fn);
  }

  private emitEvent(ev: NormalizedTurnEvent) {
    for (const fn of this.eventListeners) {
      try {
        fn(ev);
      } catch {
        // A failing listener must not stop the other listeners or the turn.
      }
    }
  }

  /** The wire log of a session: a file in the folder of the wire logs, or one that is not there yet. */
  private wireFile(sessionId: string): string {
    assertSessionId(sessionId);
    const file = wireLogOf(this.wireDir, sessionId);
    const inside = path.dirname(file) === this.wireDir;
    // The project can come from somebody else, and a link in it can lead anywhere.
    const linked = [path.dirname(this.wireDir), this.wireDir, file, olderWireLog(file)].find(place =>
      fs.lstatSync(place, { throwIfNoEntry: false })?.isSymbolicLink(),
    );
    if (!inside || linked) {
      throw new ServiceError("CORRUPT_STORE", "The wire log of the session is outside the project", {
        sessionId,
        ...(linked ? { link: linked } : {}),
      });
    }
    return file;
  }

  private appendWireRaw(
    sessionId: string,
    wirePath: string,
    wireSeqRef: { seq: number },
    secretValues: string[],
    turnId: string | null,
    direction: "in" | "out",
    rawPacket: unknown,
  ) {
    const rec: WireRecord = {
      seq: ++wireSeqRef.seq,
      ts: new Date().toISOString(),
      sessionId,
      turnId,
      direction,
      packet: scrubWireValue(rawPacket, secretValues),
    };
    fs.appendFileSync(wirePath, JSON.stringify(rec) + "\n");
    for (const fn of this.wireListeners) {
      try {
        fn(rec);
      } catch {
        // A failing listener must not stop the other listeners or the turn; the record is already on disk.
      }
    }
  }

  private appendWire(live: LiveSession, turnId: string | null, direction: "in" | "out", rawPacket: unknown) {
    this.appendWireRaw(live.sessionId, live.wirePath, live.wireSeqRef, live.secretValues, turnId, direction, rawPacket);
  }

  hasActiveTurns(): boolean {
    for (const s of this.sessions.values()) {
      if (s.activeTurnId) return true;
    }
    return false;
  }

  /** The keys that the agents of the live sessions have got: they must not stand in a log. */
  secrets(): string[] {
    return [...this.sessions.values()].flatMap(live => live.secretValues);
  }

  /** The live mode is below the recorded one only when the lowering could not be written to the journal. */
  private currentMode(session: SessionRecord): PermissionMode {
    const live = this.sessions.get(session.sessionId);
    return live && PERMISSION_RANK[live.permissionMode] < PERMISSION_RANK[session.permissionMode]
      ? live.permissionMode
      : session.permissionMode;
  }

  /**
   * The highest mode a child of this session may have now. A journal from before SessionPermissionLowered, or one whose
   * write failed, does not show that a parent was lowered before the host restarted, so one that is not live gives only
   * the lowest.
   */
  private childLimit(parent: SessionRecord): PermissionMode {
    return this.sessions.has(parent.sessionId) ? this.currentMode(parent) : "supervised";
  }

  /** The mode of a session that is started without one: the default of the settings, but not above its parent. */
  private defaultMode(parentSessionId: string | null, policy: HostConfig | null): PermissionMode {
    const mode = policy?.defaultPermissionMode ?? DEFAULT_PERMISSION_MODE;
    // assertMayStart refuses a parent that does not exist.
    const parent = parentSessionId ? this.project.sessions.get(parentSessionId) : undefined;
    const limit = parent ? this.childLimit(parent) : mode;
    return PERMISSION_RANK[mode] > PERMISSION_RANK[limit] ? limit : mode;
  }

  private assertMayStart(sessionId: string, parentSessionId: string | null, mode: PermissionMode) {
    // A second start would replace the live session and undo a lowering of its mode.
    if (this.sessions.has(sessionId)) {
      throw new ServiceError("INVALID_REQUEST", "Session is already live: " + sessionId);
    }
    // Windows and macOS would give both one wire log.
    const key = sessionId.toLowerCase();
    for (const other of this.project.sessions.keys()) {
      if (other === sessionId || other.toLowerCase() !== key) continue;
      throw new ServiceError("INVALID_REQUEST", `Session ID differs from "${other}" only in case; use a new one`);
    }
    // Started again after a restart, a session keeps the limit of its journal.
    const recorded = this.project.sessions.get(sessionId);
    if (recorded) enforcePermissionCeiling(recorded.permissionMode, mode);
    const policy = this.getPolicy ? this.getPolicy() : null;
    if (policy) {
      enforcePermissionCeiling(policy.maxPermissionCeiling, mode);
    }
    if (!parentSessionId) return;
    const parent = this.project.sessions.get(parentSessionId);
    if (!parent) {
      throw new ServiceError("INVALID_REQUEST", "Unknown parent session: " + parentSessionId);
    }
    const limit = this.childLimit(parent);
    if (this.sessions.has(parentSessionId)) {
      enforcePermissionCeiling(limit, mode);
    } else if (mode !== limit) {
      throw new ServiceError(
        "SANDBOX_DENIED",
        `Parent session ${parentSessionId} is not live, so its current permission mode is unknown: its child can only be 'supervised', not '${mode}'`,
        { parentSessionId, requestedMode: mode },
      );
    }
  }

  listSessions() {
    return [...this.project.sessions.values()].map(({ agentSessionId: _, ...s }) => ({
      ...s,
      permissionMode: this.currentMode(s),
      // One that is being closed takes no more turns.
      live: Boolean(this.sessions.get(s.sessionId) && !this.sessions.get(s.sessionId)!.closing),
      activeTurnId: this.sessions.get(s.sessionId)?.activeTurnId ?? null,
    }));
  }

  /** The turns that run now, of one session or of all. One whose end is in the journal already is over for the clients. */
  runningTurns(sessionId?: string): RunningTurn[] {
    return [...this.sessions.values()].flatMap(({ activeTurn: turn, profile, sessionId: id }) => {
      if (!turn || (sessionId && id !== sessionId) || this.project.turns.get(turn.turnId)?.outcome) return [];
      const { turnId, threadId, startedAt } = turn;
      return [{ sessionId: id, turnId, threadId, profileId: profile.id, startedAt, ...turn.text.read() }];
    });
  }

  usesWorktree(id: string) {
    return Array.from(this.sessions.values()).some(s => s.worktree?.id === id);
  }
  async startSession(input: StartSessionInput): Promise<StartedSession> {
    if (input.parentSessionId && this.project.sessions.get(input.parentSessionId)?.worktreeId !== input.worktree?.id)
      throw new ServiceError("SANDBOX_DENIED", "Delegate cannot switch worktree");
    if (input.worktree && (input.cwd || input.isBlindReview || input.resumeThreadId || !input.threadId))
      throw new ServiceError("INVALID_REQUEST", "Invalid worktree session");
    this.project.assertHealthy();
    if (!input.isBlindReview) {
      const { threadId, sessionId, parentSessionId, cwd, resumeThreadId } = input;
      const isOfChat = threadId && !sessionId && !parentSessionId && !cwd && !resumeThreadId;
      return isOfChat ? this.sessionOfChat({ ...input, threadId }) : this.launchSession(input, null);
    }
    const folder = createReviewFolder(this.project.root);
    try {
      return await this.launchSession(input, folder);
    } catch (err) {
      await folder.remove();
      throw err;
    }
  }

  /**
   * The session of a chat with this agent, model and mode: the one that still runs, else a new one. That goes on with the
   * conversation of the last one if its agent can do so. A window that is loaded again knows none of its sessions, and a host
   * that is started again has none, so the journal says which session is of the chat.
   */
  private async sessionOfChat(input: StartSessionInput & { threadId: string }): Promise<StartedSession> {
    const { threadId, profileId } = input;
    const model = input.model?.trim() || null;
    const { profile, policy } = this.enabledProfile(profileId);
    const permissionMode = validatePermissionMode(input.permissionMode ?? this.defaultMode(null, policy));
    const key = JSON.stringify([threadId, profileId, model, permissionMode, input.worktree?.id]);
    // The window may have been loaded again while its session was starting.
    for (let starting; (starting = this.startingChats.get(key));) await starting;

    // A child has the limit of its parent, and a lowered session is one of its lower mode.
    const ofChat = [...this.project.sessions.values()].filter(
      session =>
        session.threadId === threadId &&
        session.worktreeId === input.worktree?.id &&
        session.profileId === profileId &&
        session.model === model &&
        !session.parentSessionId &&
        this.currentMode(session) === permissionMode,
    );
    const live = ofChat
      .map(({ sessionId }) => this.sessions.get(sessionId))
      .findLast(
        session =>
          session &&
          !session.closing &&
          !session.transport.gone &&
          !session.reviewFolder &&
          session.profile === profile &&
          session.cwd === path.resolve(input.worktree?.directory ?? this.project.root),
      );
    if (live) {
      // As for a new one: since its start the ceiling may have been lowered, or the approval of a key revoked.
      if (policy) enforcePermissionCeiling(policy.maxPermissionCeiling, live.permissionMode);
      live.agentEnv();
      if (input.ownerClientId) this.acquireLease(live.sessionId, input.ownerClientId);
      return {
        ...live.started,
        origin: live.hadTurn ? "live" : live.started.origin,
        permissionMode: live.permissionMode,
        model: live.effectiveModel ?? live.model,
        modelSelectionVerified: live.modelSelectionVerified,
      };
    }

    const last = ofChat.findLast(session => session.agentSessionId && !this.sessions.has(session.sessionId));
    const started = this.launchSession({ ...input, permissionMode }, null, last);
    this.startingChats.set(key, started);
    try {
      return await started;
    } finally {
      this.startingChats.delete(key);
    }
  }

  private enabledProfile(profileId: string) {
    const profile = this.profiles.get(profileId);
    if (!profile) throw new ServiceError("HARNESS_UNAVAILABLE", "Unknown harness profile: " + profileId);
    const policy = this.getPolicy ? this.getPolicy() : null;
    assertEnabled(profile, policy);
    return { profile, policy };
  }

  /**
   * With a `reviewFolder` the agent is a blind reviewer: it works there, and nothing that it gets names the project. `before`
   * is the session whose conversation the agent goes on with, if it can.
   */
  private async launchSession(
    input: StartSessionInput,
    reviewFolder: AgentFolder | null,
    before?: SessionRecord,
  ): Promise<StartedSession> {
    const { profile, policy } = this.enabledProfile(input.profileId);
    const threadId = reviewFolder ? undefined : input.threadId;
    // The ID may come from a client as any JSON. Only these mean that there is none; `wireFile` checks all others.
    const none = input.sessionId === undefined || input.sessionId === null || input.sessionId === "";
    const sessionId = none ? randomUUID() : input.sessionId!;
    const wirePath = this.wireFile(sessionId);
    const parentSessionId = input.parentSessionId ?? null;
    const askedMode = reviewFolder ? "supervised" : input.permissionMode;
    const permissionMode = validatePermissionMode(askedMode ?? this.defaultMode(parentSessionId, policy));
    this.assertMayStart(sessionId, parentSessionId, permissionMode);

    const keychainRefs = this.keychain ? new Set(this.keychain.listRefs()) : undefined;
    const probe = probeHarnessProfile(profile, {
      ...this.probeEnv,
      ...(keychainRefs ? { keychainRefs } : {}),
      checkVersion: true,
    });
    if (!probe.effectiveTransport) {
      const reason =
        probe.bridgeStatus === "missing" && probe.cliStatus === "found"
          ? `CLI '${profile.nativeBinary}' found at ${probe.cliPath}, but ACP bridge '${profile.executable}' is missing`
          : `Harness '${profile.name}' (${profile.executable}) is not installed`;
      throw new ServiceError("HARNESS_UNAVAILABLE", reason, probe);
    }
    if (!input.allowUnverifiedAuth && probe.authStatus === "needs-login") {
      throw new ServiceError("HARNESS_UNAVAILABLE", probe.authHint, probe);
    }

    const useFallback = probe.effectiveTransport === profile.fallbackTransport && Boolean(profile.fallbackExecutable);
    const execName = useFallback ? profile.fallbackExecutable! : profile.executable;
    const execArgs = useFallback ? (profile.fallbackArguments ?? []) : profile.arguments;
    const resolvedBin = resolveExecutable(execName, profile.searchSubdirs, this.probeEnv);
    if (!resolvedBin) {
      throw new ServiceError("HARNESS_UNAVAILABLE", `Executable '${execName}' could not be resolved`, probe);
    }

    const sourceEnv = this.probeEnv.env ?? process.env;
    const homeDir = this.probeEnv.homeDir ?? os.homedir();
    /** Also the keys that the agent had before: what it said with them may still come. */
    const secretValues: string[] = [];
    // Asked for each process: since the last one the agent may have been switched off, its approval revoked, or the program
    // or a key replaced.
    const agentEnv = () => {
      const now = this.getPolicy?.() ?? null;
      assertEnabled(profile, now);
      const built = buildHarnessEnv(profile, resolvedBin, sourceEnv, this.keychain, now);
      for (const secret of built.secretValues) if (!secretValues.includes(secret)) secretValues.push(secret);
      return reviewFolder ? withoutProjectPath(built.env, this.project.root, homeDir) : built.env;
    };
    const firstEnv = agentEnv();
    // Both are files in the project, and the MCP server reads the project.
    const mcp = reviewFolder
      ? { configPath: null, servers: [] }
      : materializeMcpConfig(this.project.root, input.scienceMcpPath ?? this.scienceMcpPath);
    const playbookPath = reviewFolder ? null : materializePlaybook(this.project.root);

    for (const srv of mcp.servers) {
      for (const [k, v] of Object.entries(srv.env ?? {})) {
        if (typeof v === "string" && v.length >= 4 && /token|secret|key|pass|auth/i.test(k)) {
          if (!secretValues.includes(v)) secretValues.push(v);
        }
      }
    }

    const requestId = input.requestId || `session/${sessionId}/start`;
    const cwd = reviewFolder?.dir ?? path.resolve(input.worktree?.directory ?? input.cwd ?? this.project.root);
    const accountKey = profile.id === "codex" ? resolveCodexAccountKey(homeDir) : "default";
    const manualModelPin = Boolean(input.model && input.model.trim());
    const profileDefaultModel = policy?.profileModelDefaults?.[profile.id]?.defaultModel ?? null;
    const allowFallback = policy ? Boolean(policy.allowFallbackToVerifiedModel) : true;
    const preferredVerified =
      !manualModelPin && !profileDefaultModel && allowFallback
        ? this.modelHealth.getPreferredVerifiedModel(profile.id, accountKey)
        : null;
    const requestedModel = manualModelPin ? input.model!.trim() : profileDefaultModel || preferredVerified;

    fs.mkdirSync(this.wireDir, { recursive: true });
    limitWireFolder(this.wireDir, this.sessions.keys());
    if (!fs.existsSync(wirePath)) fs.writeFileSync(wirePath, "");
    const wireSeqRef = { seq: 0 };
    // The ID means something only to the program that has made it.
    let resumeId =
      input.resumeThreadId ||
      (before?.effectiveTransport === probe.effectiveTransport ? agentSessionIdOf(before.agentSessionId) : undefined);

    const createAndStartTransport = async (overrideModel: string | null, strictPin = false, env = agentEnv()) => {
      const live = this.sessions.get(sessionId);
      if (live?.closing) throw new Error("Session is being closed");
      let tr: HarnessTransportHandle;
      if (probe.effectiveTransport === "codex-app-server") {
        tr = new CodexAppServerTransport(resolvedBin, execArgs, env);
      } else if (probe.effectiveTransport === "stream-json") {
        tr = new StreamJsonTransport(resolvedBin, execArgs, agentEnv);
      } else {
        tr = new AcpTransport(resolvedBin, execArgs, env);
      }
      // Closing the session must end a restarted agent also while it starts.
      if (live) live.transport = tr;
      try {
        // An agent that is restarted for another model gets the mode the session has now.
        const mode = live?.permissionMode ?? permissionMode;
        let boundServers: typeof mcp.servers = [];
        if (input.worktree) await input.worktree.validate();
        if (
          probe.effectiveTransport === "acp" &&
          mcp.servers.length &&
          (input.worktree || cwd === path.resolve(this.project.root))
        ) {
          const parent = parentSessionId ? this.sessions.get(parentSessionId) : undefined;
          const grant = await scienceAccess(
            tr,
            {
              projectId: this.project.projectId,
              sessionId,
              threadId: threadId ?? null,
              parentSessionId,
              worktreeId: input.worktree?.id ?? null,
            },
            () => {
              const current = this.sessions.get(sessionId);
              if (
                !current ||
                current.closing ||
                current.reviewFolder ||
                current.transport !== tr ||
                (threadId && current.threadId !== threadId) ||
                current.cwd !== cwd ||
                current.worktree?.id !== input.worktree?.id ||
                current.transport.gone
              )
                return false;
              if (parentSessionId) {
                if (!parent || this.sessions.get(parentSessionId) !== parent) return false;
                let pid: string | null = parentSessionId;
                const visited = new Set<string>([sessionId]);
                while (pid) {
                  if (visited.has(pid)) return false;
                  visited.add(pid);
                  const anc = this.sessions.get(pid);
                  if (!anc || anc.closing || anc.reviewFolder || anc.transport.gone) return false;
                  pid = anc.parentSessionId;
                }
              }
              return true;
            },
          );
          secretValues.push(grant.ADEPT_MCP_TOKEN);
          boundServers = mcp.servers.map(s => ({ ...s, env: { ...s.env, ADEPT_PROJECT_ROOT: cwd, ...grant } }));
        }
        const started = await tr.start(cwd, overrideModel, mode, {
          mcpServers: boundServers,
          ...(mcp.configPath ? { mcpConfigPath: mcp.configPath } : {}),
          // One that is restarted goes on with what it has got by now.
          ...(threadId && live
            ? { resumeThreadId: live.remoteSessionId }
            : resumeId
              ? { resumeThreadId: resumeId }
              : {}),
          keepThread: Boolean(threadId),
          strictModelPin: strictPin,
          onWire: (dir, pkt) =>
            this.appendWireRaw(sessionId, wirePath, wireSeqRef, secretValues, "session-init", dir, pkt),
        });
        if (started.discoveredModels && probe.effectiveTransport === "acp" && this.onModelsDiscovered) {
          try {
            const parsedModels = parseAcpSessionModels(profile, started.discoveredModels);
            if (parsedModels.models.length > 1) {
              this.onModelsDiscovered(profile, parsedModels);
            }
          } catch {
            // Discovered models are optional; the session works with the configured model.
          }
        }
        return {
          transport: tr,
          remoteSessionId: started.remoteSessionId,
          resumed: Boolean(started.resumed),
          requestedModel: started.requestedModel ?? overrideModel,
          resolvedModel: started.resolvedModel ?? null,
          modelSelectionVerified: Boolean(started.modelSelectionVerified),
          modelVerificationReason: started.modelVerificationReason,
        };
      } catch (err) {
        await closeAgent(tr, sessionId);
        throw err;
      }
    };

    const initial = await createAndStartTransport(requestedModel, manualModelPin, firstEnv).catch(err => {
      // Without the old conversation, in case that is what ends the agent: else the chat would never get one again.
      if (!before || !resumeId || err instanceof ServiceError) throw err;
      logFailure("SESSION_NOT_RESUMED", `Session ${before.sessionId} of chat ${threadId}`, err);
      resumeId = undefined;
      return createAndStartTransport(requestedModel, manualModelPin);
    });
    const transport = initial.transport;
    const remoteSessionId = initial.remoteSessionId;
    try {
      // The ceiling, parent, or worktree state may have changed while the agent started.
      this.assertMayStart(sessionId, parentSessionId, permissionMode);
      if (input.worktree) await input.worktree.validate();
    } catch (err) {
      await closeAgent(transport, sessionId);
      throw err;
    }
    const configuredFallback = profile.id === "codex" && !requestedModel ? readCodexConfiguredDefault(homeDir) : null;
    // Never treat requestedModel as proof of resolvedModel unless verified by transport.
    const verifiedResolved = initial.resolvedModel || null;
    const effectiveModel = verifiedResolved || configuredFallback || null;
    const model = manualModelPin ? input.model!.trim() : null;

    const started: StartedSession = {
      sessionId,
      origin: initial.resumed ? "resumed" : "new",
      seq: 0,
      profileId: profile.id,
      model: effectiveModel ?? model,
      requestedModel: manualModelPin ? model : requestedModel,
      resolvedModel: verifiedResolved,
      modelSelectionVerified: initial.modelSelectionVerified,
      ...(initial.modelVerificationReason ? { modelVerificationReason: initial.modelVerificationReason } : {}),
      permissionMode,
      effectiveTransport: probe.effectiveTransport,
      capabilities: probe.capabilities,
      degradedControls: probe.degradedControls,
      cliVersion: probe.cliVersion,
      bridgeVersion: probe.bridgeVersion,
    };
    const live: LiveSession = {
      sessionId,
      started,
      hadTurn: false,
      ...(threadId ? { threadId, boundThreadId: threadId } : {}),
      parentSessionId,
      remoteSessionId,
      profile,
      model,
      requestedModel: manualModelPin ? model : requestedModel,
      effectiveModel,
      modelSelectionVerified: initial.modelSelectionVerified,
      modelVerificationReason: initial.modelVerificationReason,
      manualModelPin,
      accountKey,
      cwd,
      ...(input.worktree ? { worktree: input.worktree } : {}),
      agentEnv,
      transportFactory: createAndStartTransport,
      permissionMode,
      transport,
      wirePath,
      wireSeqRef,
      secretValues,
      activeTurnId: null,
      activeTurnPromise: null,
      activeTurn: null,
      turnQueue: [],
      steering: false,
      allowedEnvironments: new Set(),
      allowedPermissions: new Set(),
      reviewFolder,
      mcpConfigPath: mcp.configPath,
      playbookPath,
    };
    this.sessions.set(sessionId, live);
    if (input.ownerClientId) {
      this.acquireLease(sessionId, input.ownerClientId);
    }

    let event: EventRecord;
    try {
      event = this.project.commit({
        requestId,
        type: "SessionStarted",
        data: {
          ...(input.worktree ? { worktreeId: input.worktree.id } : {}),
          sessionId,
          profileId: profile.id,
          provider: profile.id,
          model,
          permissionMode,
          parentSessionId,
          effectiveTransport: probe.effectiveTransport,
          capabilities: probe.capabilities,
          cliVersion: probe.cliVersion,
          bridgeVersion: probe.bridgeVersion,
          ...(threadId ? { threadId } : {}),
          ...(before && initial.resumed ? { resumedSessionId: before.sessionId } : {}),
        },
      });
    } catch (err) {
      // The project may have closed while the agent started: nobody would stop the agent of this session.
      this.sessions.delete(sessionId);
      this.leases.delete(sessionId);
      await closeAgent(transport, sessionId);
      throw err;
    }

    this.emitEvent({
      type: "session.started",
      sessionId,
      profileId: profile.id,
      model,
      permissionMode,
    });

    started.seq = event.seq;
    return { ...started };
  }

  /** The session for a new turn. */
  private openSession(sessionId: string): LiveSession {
    const live = this.sessions.get(sessionId);
    if (!live || live.closing) {
      throw new ServiceError("HARNESS_UNAVAILABLE", "No active live session: " + sessionId);
    }
    return live;
  }

  /**
   * An agent gets a message once, also if a client repeats its request because it had no answer, and never one that the
   * user has removed.
   */
  private assertNewTurn({ turnId, requestId }: SendTurnInput) {
    if (turnId && this.project.turns.has(turnId)) {
      throw new ServiceError("INVALID_REQUEST", "This turn was already sent: " + turnId);
    }
    const removed = [turnId, requestId].find(id => id && this.removedTurns.has(id));
    if (removed) throw new ServiceError("INVALID_REQUEST", "This message was removed from the queue: " + removed);
  }

  private assertPrompt(prompt: unknown) {
    if (typeof prompt !== "string" || !prompt.trim()) {
      throw new ServiceError("INVALID_REQUEST", "Prompt must be a non-empty string");
    }
  }

  /** The journal refuses such a turn as well, but only when it starts. */
  private assertPinnedModel(live: LiveSession, pinnedModel: string | null | undefined) {
    if (!live.model || !pinnedModel || pinnedModel === live.model) return;
    throw new ServiceError(
      "MODEL_PIN_VIOLATION",
      `Session model is pinned to '${live.model}'; cannot switch silently to '${pinnedModel}'`,
      { sessionId: live.sessionId, pinnedModel: live.model, requestedModel: pinnedModel },
    );
  }

  /** `queued`: the message came by queue or steer, and the host puts it into the chat. */
  private assertSessionThread(live: LiveSession, input: SendTurnInput) {
    if (live.boundThreadId && input.threadId && input.threadId !== live.boundThreadId) {
      throw new ServiceError(
        "INVALID_REQUEST",
        live.worktree ? "Thread does not own this worktree session" : "Session belongs to another thread",
      );
    }
  }

  async sendTurn(input: SendTurnInput, { queued = false } = {}) {
    this.project.assertHealthy();
    const live = this.openSession(input.sessionId);
    this.assertSessionThread(live, input);
    if (live.worktree) {
      await live.worktree.validate();
      if (this.openSession(input.sessionId) !== live)
        throw new ServiceError("HARNESS_UNAVAILABLE", "Worktree session changed");
    }
    if (live.activeTurnId) {
      throw new ServiceError("ATTEMPT_ACTIVE", "Session already has an active turn: " + live.activeTurnId);
    }
    this.assertNewTurn(input);
    const policy = this.getPolicy ? this.getPolicy() : null;
    if (policy) {
      enforcePermissionCeiling(policy.maxPermissionCeiling, live.permissionMode);
    }
    this.assertPrompt(input.prompt);
    // Before the journal has that an approved plan is executed.
    this.assertPinnedModel(live, input.pinnedModel);

    if (input.threadId) live.threadId ??= input.threadId;
    const turnId = input.turnId || randomUUID();
    const requestId = input.requestId || `turn/${turnId}/start`;
    const pinnedModel = input.pinnedModel ?? live.model;
    const planGatePolicyActive = Boolean(policy?.requirePlanGateForMutating);
    let activeApprovedPlan: ProposedPlan | null = null;
    let effectiveMode = input.mode;
    if (input.mode === "plan") {
      effectiveMode = "plan";
    } else if (planGatePolicyActive && input.mutating === true && input.mode !== "review") {
      const check = this.isPlanApprovedForTurn(live, input, policy);
      if (check.ok) {
        activeApprovedPlan = check.plan;
      } else {
        effectiveMode = "plan";
      }
    } else if (input.approvedPlanId) {
      const check = this.isPlanApprovedForTurn(live, input, policy);
      if (check.ok) {
        activeApprovedPlan = check.plan;
      }
    }
    const bodyPrompt =
      effectiveMode === "plan"
        ? `[PLAN_GATE: Propose a structured step-by-step plan ONLY. Do NOT mutate files or run destructive commands until approved.]\n\n${input.prompt}`
        : activeApprovedPlan
          ? buildApprovedPlanExecutionPrompt(activeApprovedPlan)
          : input.prompt;
    const effectivePrompt = input.languageDirective ? `${input.languageDirective}\n\n${bodyPrompt}` : bodyPrompt;
    const promptDigest = this.project.put(Buffer.from(effectivePrompt, "utf8"));

    if (activeApprovedPlan) {
      this.project.commit({
        requestId: `plan/${activeApprovedPlan.planId}/rev-${activeApprovedPlan.revision ?? 1}/exec-${turnId}`,
        type: "PlanDecided",
        data: {
          planId: activeApprovedPlan.planId,
          decision: "executing",
          decidedAt: new Date().toISOString(),
          executionPromptDigest: promptDigest,
        },
      });
    }

    const turnThreadId = input.threadId ?? live.threadId;
    const agentSessionId = live.remoteSessionId;
    // Domain validates MODEL_PIN_VIOLATION before launching turn.
    this.project.commit({
      requestId,
      type: "TurnStarted",
      data: {
        sessionId: live.sessionId,
        turnId,
        promptDigest,
        pinnedModel,
        // A chat never takes up the session of a blind reviewer, whoever sends it a message.
        ...(turnThreadId && !live.reviewFolder ? { threadId: turnThreadId, agentSessionId } : {}),
      },
    });

    limitWireLog(live.wirePath);
    live.activeTurnId = turnId;
    live.hadTurn = true;
    const turn: ActiveTurn = {
      turnId,
      threadId: turnThreadId ?? null,
      mode: input.mode ?? "research",
      startedAt: Date.now(),
      text: new TurnText(),
    };
    live.activeTurn = turn;
    if (queued) this.showQueuedMessage(live, turn, input.prompt);

    const approvedRevision = activeApprovedPlan?.revision ?? 1;
    /** Not any more once the user has rejected or revised the plan during its turn. */
    const planStillHolds = () => {
      const plan = activeApprovedPlan && this.project.plans.get(activeApprovedPlan.planId);
      return plan?.status === "executing" && (plan.revision ?? 1) === approvedRevision;
    };
    const requestApproval = async (req: ApprovalPromptRequest): Promise<AgentDecision> => {
      const heldByPlanGate = () =>
        Boolean(this.getPolicy?.().requirePlanGateForMutating) && !planStillHolds() && !isKnownNonMutating(req);
      const blockedByPlanGate = heldByPlanGate();
      const effectiveSummary = blockedByPlanGate ? `[Plan Gate] ${req.summary}` : req.summary;
      const asked = {
        ...(req.permissions ? { permissions: req.permissions } : {}),
        ...(req.environment !== undefined ? { environment: req.environment } : {}),
      };
      this.project.commit({
        requestId: `approval/${req.approvalId}/request`,
        type: "ApprovalRequested",
        data: {
          sessionId: live.sessionId,
          turnId,
          approvalId: req.approvalId,
          toolName: req.toolName,
          ...(req.toolKind ? { toolKind: req.toolKind } : {}),
          summary: effectiveSummary,
          ...asked,
          permissionMode: live.permissionMode,
          ...(turnThreadId ? { threadId: turnThreadId } : {}),
        },
      });
      // Permissions are paths or the network, which the user must have seen: only the same ones are allowed already.
      const allowedBefore = req.permissions
        ? req.permissions.length > 0 && permissionKeys(req).every(key => live.allowedPermissions.has(key))
        : live.allowedEnvironments.has(req.environment);
      if (!blockedByPlanGate && !req.malformed && (live.permissionMode === "full" || allowedBefore)) {
        this.emitEvent({
          type: "approval.requested",
          sessionId: live.sessionId,
          turnId,
          approvalId: req.approvalId,
          toolName: req.toolName,
          ...(req.toolKind ? { toolKind: req.toolKind } : {}),
          summary: effectiveSummary,
          ...asked,
        });
        const autoDecision: ApprovalDecision = "allow-session";
        const automatic: AutomaticApproval = live.permissionMode === "full" ? "full" : "session";
        this.project.commit({
          requestId: `approval/${req.approvalId}/resolve`,
          type: "ApprovalResolved",
          data: {
            sessionId: live.sessionId,
            turnId,
            approvalId: req.approvalId,
            decision: autoDecision,
            // The reason of a user may read the same, so this alone says who answered.
            automatic,
            reason:
              automatic === "full"
                ? "Session mode is full"
                : req.permissions
                  ? "These permissions are allowed for the session"
                  : "Session-wide approval active",
          },
        });
        this.emitEvent({
          type: "approval.resolved",
          sessionId: live.sessionId,
          turnId,
          approvalId: req.approvalId,
          decision: autoDecision,
        });
        return "allow-once";
      }

      const decisionPromise = new Promise<AgentDecision>(resolve => {
        this.pendingApprovals.set(req.approvalId, {
          approvalId: req.approvalId,
          sessionId: live.sessionId,
          turnId,
          request: req,
          heldByPlanGate,
          resolve,
        });
      });
      this.emitEvent({
        type: "approval.requested",
        sessionId: live.sessionId,
        turnId,
        approvalId: req.approvalId,
        toolName: req.toolName,
        ...(req.toolKind ? { toolKind: req.toolKind } : {}),
        summary: effectiveSummary,
        ...asked,
      });
      return await decisionPromise;
    };

    const textScrubber = new StreamingSecretScrubber(live.secretValues);
    const emitText = (text: string) => {
      if (!text) return;
      this.emitEvent({ type: "text.delta", sessionId: live.sessionId, turnId, text, offset: turn.text.push(text) });
    };
    const emitScrubbedEvent = (ev: NormalizedTurnEvent) => {
      if (ev.type === "text.delta") {
        emitText(textScrubber.push(ev.text));
        return;
      }
      if (ev.type === "turn.started") {
        const { threadId, startedAt } = turn;
        this.emitEvent({ ...ev, threadId, profileId: live.profile.id, startedAt });
        return;
      }
      if (ev.type === "tool.result") {
        this.emitEvent({ ...ev, output: scrubWireValue(ev.output, live.secretValues) });
        return;
      }
      if (ev.type === "turn.completed") {
        emitText(textScrubber.flush());
        this.emitEvent({
          ...ev,
          text: scrubString(ev.text, live.secretValues),
          ...(ev.error ? { error: scrubString(ev.error, live.secretValues) } : {}),
        });
        return;
      }
      this.emitEvent(ev);
    };

    const runTurn: HarnessTransportHandle["runTurn"] = opts =>
      live.transport
        .runTurn(opts)
        // The agent does not wait for these any more, or it is gone. Nothing else would end them.
        .finally(() => this.revokePendingApprovals({ turnId }, "Turn ended"));

    const runPromise = runTurn({
      sessionId: live.sessionId,
      turnId,
      prompt: effectivePrompt,
      model: live.model,
      strictModelPin: live.manualModelPin,
      permissionMode: live.permissionMode,
      onEvent: emitScrubbedEvent,
      onWire: (dir, pkt) => this.appendWire(live, turnId, dir, pkt),
      requestApproval,
    })
      .then(async initialResult => {
        emitText(textScrubber.flush());
        let result = {
          ...initialResult,
          text: scrubString(initialResult.text, live.secretValues),
          ...(initialResult.error ? { error: scrubString(initialResult.error, live.secretValues) } : {}),
        };
        let fallbackNotice: { from: string; to: string } | undefined;
        let agentGone = false;
        let usedModel = result.resolvedModel ?? live.effectiveModel ?? null;
        let modelVerified =
          result.modelSelectionVerified !== undefined ? result.modelSelectionVerified : live.modelSelectionVerified;
        let verificationReason = result.modelVerificationReason ?? live.modelVerificationReason;

        if (result.outcome === "completed" && result.text.trim().length > 0 && usedModel) {
          this.modelHealth.recordSuccess(live.profile.id, live.accountKey, usedModel);
        } else if (result.outcome === "failed" && isModelNotFoundError(result.errorCode, result.error)) {
          const failedModel = usedModel || live.requestedModel || "default";
          if (usedModel || live.requestedModel) {
            this.modelHealth.recordUnavailable(
              live.profile.id,
              live.accountKey,
              usedModel || live.requestedModel,
              result.error || "modelNotFound",
            );
          }
          // Single safe fallback ONLY when policy allows fallback, on Default (not manual pin),
          // before any partial output/tool calls, and ONLY if a previously verified alternative exists.
          const currentPolicy = this.getPolicy ? this.getPolicy() : null;
          const allowFallback = currentPolicy ? Boolean(currentPolicy.allowFallbackToVerifiedModel) : true;
          const alt =
            allowFallback && !live.manualModelPin && !input.pinnedModel && !result.hadPartialOutput
              ? this.modelHealth.getPreferredVerifiedModel(live.profile.id, live.accountKey)
              : null;
          if (alt && alt !== usedModel) {
            try {
              // Before the agent that runs is ended: if it may not be started again, the session keeps it.
              live.agentEnv();
              await closeAgent(live.transport, live.sessionId);
              agentGone = true;
              const restarted = await live.transportFactory(alt, false);
              agentGone = false;
              if (live.closing) throw new Error("Session is being closed");
              live.remoteSessionId = restarted.remoteSessionId;
              live.effectiveModel = restarted.resolvedModel || alt;
              live.modelSelectionVerified = Boolean(restarted.modelSelectionVerified);
              live.modelVerificationReason = restarted.modelVerificationReason;
              usedModel = live.effectiveModel;
              modelVerified = live.modelSelectionVerified;
              verificationReason = live.modelVerificationReason;
              const retryRes = await runTurn({
                sessionId: live.sessionId,
                turnId,
                prompt: effectivePrompt,
                model: usedModel,
                strictModelPin: false,
                permissionMode: live.permissionMode,
                onEvent: emitScrubbedEvent,
                onWire: (dir, pkt) => this.appendWire(live, turnId, dir, pkt),
                requestApproval,
              });
              emitText(textScrubber.flush());
              result = {
                ...retryRes,
                text: scrubString(retryRes.text, live.secretValues),
                ...(retryRes.error ? { error: scrubString(retryRes.error, live.secretValues) } : {}),
              };
              fallbackNotice = { from: failedModel, to: usedModel };
              if (result.outcome === "completed" && result.text.trim().length > 0 && usedModel) {
                this.modelHealth.recordSuccess(live.profile.id, live.accountKey, usedModel);
              }
            } catch (err) {
              // The fallback retry failed: keep the result of the first attempt, but say so if only the user can help.
              if (err instanceof ServiceError && isForSettings(err)) {
                const error = `The model '${failedModel}' is not available, and the agent cannot be started again with '${alt}': ${err.message}`;
                result = { ...result, error: scrubString(error, live.secretValues), errorCode: err.failure.code };
              }
            }
          }
        }

        const responseDigest = this.project.put(Buffer.from(result.text, "utf8"));
        if (!this.project.turns.get(turnId)?.outcome) {
          this.project.commit({
            requestId: `turn/${turnId}/complete`,
            type: "TurnCompleted",
            data: {
              sessionId: live.sessionId,
              turnId,
              outcome: result.outcome as TurnOutcome,
              responseDigest,
              wireStreamId: live.sessionId,
              ...(result.usage ? { usage: result.usage } : {}),
              ...(result.error ? { error: result.error } : {}),
              // It was started again for another model.
              ...(turnThreadId && !live.reviewFolder && live.remoteSessionId !== agentSessionId
                ? { agentSessionId: live.remoteSessionId }
                : {}),
            },
          });
        }
        live.activeTurnId = null;
        live.activeTurnPromise = null;
        live.activeTurn = null;
        let proposedPlan: ProposedPlan | undefined;
        if (result.outcome === "completed" && result.text.trim().length > 0 && this.onLiveTurnCompleted) {
          try {
            this.onLiveTurnCompleted({
              profileId: live.profile.id,
              model: usedModel,
              accountKey: live.accountKey,
            });
          } catch {
            // A failing completion hook must not change the turn's result.
          }
        }
        if (activeApprovedPlan && planStillHolds()) {
          try {
            this.project.commit({
              requestId: `plan/${activeApprovedPlan.planId}/rev-${approvedRevision}/finish-${turnId}`,
              type: "PlanDecided",
              data: {
                planId: activeApprovedPlan.planId,
                decision: result.outcome === "completed" ? "completed" : "aborted",
                decidedAt: new Date().toISOString(),
              },
            });
          } catch {
            // The plan stays approved if its decision cannot be recorded; the turn's result is unchanged.
          }
        }
        if (effectiveMode === "plan" && result.outcome === "completed") {
          proposedPlan = buildProposedPlan(this.project.projectId, live.sessionId, turnId, input.prompt, result.text, {
            threadId: input.threadId,
            taskId: input.taskId,
          });
          this.project.commit({
            requestId: `plan/${proposedPlan.planId}/rev-${proposedPlan.revision ?? 1}`,
            type: "PlanProposed",
            data: { plan: proposedPlan },
          });
          this.plans.set(proposedPlan.planId, proposedPlan);
          this.emitEvent({
            type: "plan.proposed",
            sessionId: live.sessionId,
            turnId,
            plan: proposedPlan,
          });
        }
        // The next message goes to a new agent, and the user has to know that.
        const errorCode =
          result.errorCode ?? (result.outcome === "failed" && live.transport.gone ? "AGENT_GONE" : undefined);
        const answer = {
          sessionId: live.sessionId,
          turnId,
          outcome: result.outcome,
          text: result.text,
          responseDigest,
          wireStreamId: live.sessionId,
          requestedModel: live.requestedModel,
          resolvedModel: usedModel,
          modelSelectionVerified: modelVerified,
          ...(verificationReason ? { modelVerificationReason: verificationReason } : {}),
          ...(usedModel ? { effectiveModel: usedModel } : {}),
          ...(fallbackNotice ? { fallbackNotice } : {}),
          ...(proposedPlan ? { proposedPlan } : {}),
          ...(activeApprovedPlan
            ? { approvedPlanId: activeApprovedPlan.planId, executionPromptDigest: promptDigest }
            : {}),
          ...(result.usage ? { usage: result.usage } : {}),
          ...(result.error ? { error: result.error } : {}),
          ...(errorCode ? { errorCode } : {}),
        };
        this.turnEnded(live, turn, answer);
        // Without an agent the next turn would never end. A closed session is started anew by its client.
        if (agentGone) {
          this.closeSession(live.sessionId).catch(err =>
            logFailure("SESSION_NOT_CLOSED", `Session ${live.sessionId} has no agent any more`, err),
          );
        } else this.drainQueue(live);
        return answer;
      })
      .catch(err => {
        emitText(textScrubber.flush());
        const error = scrubString(err instanceof Error ? err.message : String(err), live.secretValues);
        // Often nobody waits for this turn, and then nobody else gets the error.
        logFailure("TURN_NOT_RECORDED", `Turn ${turnId} of session ${live.sessionId} has no result`, error);
        if (activeApprovedPlan && planStillHolds()) {
          try {
            this.project.commit({
              requestId: `plan/${activeApprovedPlan.planId}/rev-${approvedRevision}/abort-${turnId}`,
              type: "PlanDecided",
              data: {
                planId: activeApprovedPlan.planId,
                decision: "aborted",
                decidedAt: new Date().toISOString(),
              },
            });
          } catch {
            // The plan stays approved if its decision cannot be recorded; the original error is rethrown.
          }
        }
        live.activeTurnId = null;
        live.activeTurnPromise = null;
        live.activeTurn = null;
        this.turnEnded(live, turn, {
          turnId,
          outcome: "failed",
          ...turn.text.read(),
          error,
          requestedModel: live.requestedModel,
          resolvedModel: null,
        });
        this.emitUnrecorded(live, turn);
        this.drainQueue(live);
        if (err instanceof ServiceError) {
          throw new ServiceError(err.failure.code, scrubString(err.message, live.secretValues), err.failure.details);
        }
        if (err instanceof Error) {
          err.message = scrubString(err.message, live.secretValues);
        }
        throw err;
      });

    live.activeTurnPromise = runPromise;
    if (input.awaitCompletion) {
      return await runPromise;
    }
    // Nobody waits for this turn. If its end cannot be saved, the log and the chat have the reason, and the rejection must
    // not stop the process.
    runPromise.catch(() => {});
    return { sessionId: live.sessionId, turnId, status: "running" as const };
  }

  private turnEnded(live: LiveSession, turn: ActiveTurn, result: EndedTurn["result"]) {
    const { threadId, mode, startedAt } = turn;
    if (!threadId) return;
    try {
      this.onTurnEnded?.({ threadId, mode, startedAt, profile: live.profile, result });
    } catch {
      // The turn has its result, also if the chat could not be saved.
    }
  }

  /** For the clients that show the turn as running, or do not know it: no event of the journal will tell them. */
  private emitUnrecorded(live: LiveSession, { turnId, threadId, startedAt }: ActiveTurn) {
    const { sessionId, profile } = live;
    this.emitEvent({ type: "turn.unrecorded", sessionId, turnId, threadId, profileId: profile.id, startedAt });
  }

  private showQueuedMessage(live: LiveSession, { turnId, threadId, mode }: ActiveTurn, prompt: string) {
    if (!threadId) return;
    const { profile, permissionMode } = live;
    try {
      this.onQueuedTurnStarted?.({ threadId, turnId, prompt, mode, profile, permissionMode });
    } catch {
      // The agent gets the message, also if the chat could not be saved.
    }
  }

  /** A message of the queue that is never sent. Its client has had its answer, so the chat shows it with the reason. */
  private notSent(live: LiveSession, input: SendTurnInput, reason: unknown) {
    const { sessionId } = live;
    const turnId = input.turnId || randomUUID();
    const error = scrubString(reason instanceof Error ? reason.message : String(reason), live.secretValues);
    logFailure("TURN_NOT_SENT", `Turn ${turnId} was in the queue of session ${sessionId}`, error);
    // Another request has sent the same turn meanwhile. The chat has the answer of that one.
    if (this.project.turns.has(turnId)) return;
    const threadId = input.threadId ?? live.threadId ?? null;
    const mode = input.mode ?? "research";
    const turn = { turnId, threadId, mode, startedAt: Date.now(), text: new TurnText() };
    this.showQueuedMessage(live, turn, input.prompt);
    this.turnEnded(live, turn, {
      turnId,
      outcome: "failed",
      text: "",
      error,
      errorCode: "TURN_NOT_SENT",
      requestedModel: live.requestedModel,
      resolvedModel: null,
    });
    this.emitUnrecorded(live, turn);
  }

  decideApproval(input: { approvalId: string; requestId?: string; decision: ClientApprovalDecision; reason?: string }) {
    this.project.assertHealthy();
    const pending = this.pendingApprovals.get(input.approvalId);
    const stored = this.project.approvals.get(input.approvalId);
    if (!stored) {
      throw new ServiceError("INVALID_REQUEST", "Unknown approvalId: " + input.approvalId);
    }
    if (stored.decision) {
      throw new ServiceError(
        stored.decision === "revoked" ? "APPROVAL_REVOKED" : "REVIEW_CONFLICT",
        `Approval ${input.approvalId} is already ${stored.decision}`,
        stored,
      );
    }
    const event = this.project.commit({
      requestId: input.requestId || `approval/${input.approvalId}/resolve`,
      type: "ApprovalResolved",
      data: {
        sessionId: stored.sessionId,
        turnId: stored.turnId,
        approvalId: input.approvalId,
        decision: input.decision,
        // The gate may have been switched since the request, and what counts is what comes after it.
        ...(input.decision === "allow-session" && pending?.heldByPlanGate() ? { narrowedBy: "plan-gate" } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
      },
    });
    // On a request for permissions it is about these only, else about all but permissions in the same environment. Other
    // requests still wait.
    const live = input.decision === "allow-session" ? this.sessions.get(stored.sessionId) : undefined;
    if (live && pending) {
      const { permissions, environment, malformed } = pending.request;
      if (!permissions) {
        // A malformed name is not the absence of one: nobody knows which place it means.
        if (!malformed || environment !== null) live.allowedEnvironments.add(environment);
      } else if (!malformed) {
        for (const key of permissionKeys(pending.request)) live.allowedPermissions.add(key);
      }
    }
    if (pending) {
      this.pendingApprovals.delete(input.approvalId);
      // The journal has what the user decided. That it holds for the session is for the host to know, not for the agent.
      pending.resolve(input.decision === "allow-session" ? "allow-once" : input.decision);
    }
    this.emitEvent({
      type: "approval.resolved",
      sessionId: stored.sessionId,
      turnId: stored.turnId,
      approvalId: input.approvalId,
      decision: input.decision,
      ...(input.reason ? { reason: input.reason } : {}),
    });
    return {
      approvalId: input.approvalId,
      sessionId: stored.sessionId,
      turnId: stored.turnId,
      decision: input.decision,
      seq: event.seq,
    };
  }

  revokePendingApprovals(filter: { sessionId?: string; turnId?: string }, reason: string): string[] {
    const revoked: string[] = [];
    for (const [id, pending] of [...this.pendingApprovals.entries()]) {
      if (filter.sessionId && pending.sessionId !== filter.sessionId) continue;
      if (filter.turnId && pending.turnId !== filter.turnId) continue;
      this.pendingApprovals.delete(id);
      try {
        if (!this.project.approvals.get(id)?.decision) {
          this.project.commit({
            // Not to be guessed: a client could use the ID for a command of its own, and this event would be refused.
            requestId: `approval/${id}/revoke/${randomUUID()}`,
            type: "ApprovalResolved",
            data: {
              sessionId: pending.sessionId,
              turnId: pending.turnId,
              approvalId: id,
              decision: "revoked",
              reason,
            },
          });
        }
      } catch {
        // The project cannot be written any more, and its next command says so. The agent still gets its answer, and the
        // other approvals are revoked too; the journal keeps this one open.
      }
      this.emitEvent({
        type: "approval.resolved",
        sessionId: pending.sessionId,
        turnId: pending.turnId,
        approvalId: id,
        decision: "revoked",
        reason,
      });
      pending.resolve("revoked");
      revoked.push(id);
    }
    return revoked;
  }

  private drainQueue(live: LiveSession) {
    if (live.steering || live.activeTurnId) return;
    if (live.turnQueue.length === 0) {
      // Not before: each message that waited has failed with the reason in the chat. A client starts another session.
      if (live.transport.gone) {
        this.closeSession(live.sessionId).catch(err =>
          logFailure("SESSION_NOT_CLOSED", `Session ${live.sessionId} has no agent any more`, err),
        );
      }
      return;
    }
    const policy = this.getPolicy ? this.getPolicy() : null;
    if (policy && PERMISSION_RANK[live.permissionMode] > PERMISSION_RANK[policy.maxPermissionCeiling]) {
      this.lowerSession(live, policy.maxPermissionCeiling);
    }
    const next = live.turnQueue.shift()!;
    this.queueChanged(live);
    void this.sendTurn({ ...next.input, awaitCompletion: false }, { queued: true }).catch(err => {
      this.notSent(live, next.input, err);
      // The others do not wait for it.
      this.drainQueue(live);
    });
  }

  /** Puts a message into the queue, unless a repeated request finds it there. `first`: before the others. */
  private enqueue(live: LiveSession, input: SendTurnInput, { first = false } = {}) {
    const { sessionId } = live;
    const { requestId } = input;
    const answer = ({ queueId }: QueuedTurnItem, at: number) => ({
      sessionId,
      queueId,
      status: "queued" as const,
      position: at + 1,
    });
    const before = live.turnQueue.findIndex(
      ({ turnId, input: given }) =>
        (input.turnId && turnId === input.turnId) || (requestId && given.requestId === requestId),
    );
    if (before >= 0) return answer(live.turnQueue[before], before);
    const turnId = input.turnId || randomUUID();
    const item = {
      queueId: randomUUID(),
      sessionId,
      turnId,
      threadId: input.threadId ?? live.threadId ?? null,
      profileId: live.profile.id,
      prompt: input.prompt,
      mode: input.mode,
      pinnedModel: input.pinnedModel ?? live.model,
      enqueuedAt: new Date().toISOString(),
      input: { ...input, turnId },
    };
    if (first) live.turnQueue.unshift(item);
    else live.turnQueue.push(item);
    this.queueChanged(live);
    const queued = answer(item, live.turnQueue.indexOf(item));
    this.emitEvent({ type: "turn.queued", sessionId, queueId: queued.queueId, position: queued.position });
    return queued;
  }

  private queueOf({ turnQueue }: LiveSession): QueuedTurnItem[] {
    return turnQueue.map(({ input: _, ...item }) => item);
  }

  private queueChanged(live: LiveSession) {
    this.emitEvent({ type: "queue.changed", sessionId: live.sessionId, queue: this.queueOf(live) });
  }

  /** The messages that wait, for a client that did not see them come. */
  queuedTurns(sessionId?: string): QueuedTurnItem[] {
    const all = [...this.sessions.values()];
    return all.filter(live => !sessionId || live.sessionId === sessionId).flatMap(live => this.queueOf(live));
  }

  /** The user takes a message back. The agent may have got it in the meantime, and then its turn goes on. */
  unqueueTurn(sessionId: string, turnId: string): TurnUnqueueResult {
    const live = this.sessions.get(sessionId);
    const at = live?.turnQueue.findIndex(item => item.turnId === turnId) ?? -1;
    if (live && at >= 0) {
      const [{ input }] = live.turnQueue.splice(at, 1);
      this.removedTurns.add(turnId);
      if (input.requestId) this.removedTurns.add(input.requestId);
      this.queueChanged(live);
    }
    const started = this.project.turns.has(turnId);
    const status = started ? "started" : this.removedTurns.has(turnId) ? "removed" : "notQueued";
    return { sessionId, turnId, status };
  }

  async queueTurn(input: SendTurnInput) {
    const live = this.openSession(input.sessionId);
    this.assertSessionThread(live, input);
    this.assertNewTurn(input);
    this.assertPrompt(input.prompt);
    this.assertPinnedModel(live, input.pinnedModel);
    if (!live.activeTurnId) {
      return await this.sendTurn(input, { queued: true });
    }
    return this.enqueue(live, input);
  }

  async steerTurn(input: SendTurnInput) {
    const live = this.openSession(input.sessionId);
    this.assertSessionThread(live, input);
    this.assertNewTurn(input);
    // Before the running turn is stopped for it.
    this.assertPrompt(input.prompt);
    this.assertPinnedModel(live, input.pinnedModel);
    live.steering = true;
    try {
      if (live.activeTurnId) {
        await this.cancelTurn(live.sessionId, live.activeTurnId, 2000);
      }
      if (live.activeTurnId) {
        // Steering turn goes to the front of the queue if stop was unconfirmed.
        return this.enqueue(live, input, { first: true });
      }
      return await this.sendTurn(input, { queued: true });
    } finally {
      live.steering = false;
      this.drainQueue(live);
    }
  }

  /** Approvals in journal order, optionally only those of one thread or session. */
  listApprovals(filter: { threadId?: string; sessionId?: string } = {}): ApprovalHistoryItem[] {
    this.project.assertHealthy();
    const out: ApprovalHistoryItem[] = [];
    for (const a of this.project.approvals.values()) {
      if (filter.threadId && a.threadId !== filter.threadId) continue;
      if (filter.sessionId && a.sessionId !== filter.sessionId) continue;
      out.push({ ...a });
    }
    return out;
  }

  listPlans(sessionId?: string, threadId?: string): ProposedPlan[] {
    const all = [...this.project.plans.values()];
    return all.filter(p => {
      if (sessionId && p.sessionId !== sessionId) return false;
      if (threadId && p.threadId !== threadId) return false;
      return true;
    });
  }

  approvePlan(
    planId: string,
    opts?:
      | string
      | {
          reason?: string;
          approvedBy?: string;
          expectedRevision?: number;
          expectedDigest?: string;
          sessionId?: string;
        },
  ): ProposedPlan {
    this.project.assertHealthy();
    const plan = this.project.plans.get(planId);
    if (!plan) throw new ServiceError("INVALID_REQUEST", "Unknown planId: " + planId);
    const options = typeof opts === "string" ? { reason: opts } : (opts ?? {});
    const currentRev = plan.revision ?? 1;
    if (options.expectedRevision !== undefined && options.expectedRevision !== currentRev) {
      throw new ServiceError(
        "REVIEW_CONFLICT",
        `Plan ${planId} revision mismatch (expected ${options.expectedRevision}, actual ${currentRev})`,
      );
    }
    if (options.expectedDigest && plan.planDigest && options.expectedDigest !== plan.planDigest) {
      throw new ServiceError("REVIEW_CONFLICT", `Plan ${planId} digest mismatch`);
    }
    // An approved plan whose turn has not begun can be approved again: its session may be gone by now.
    if (plan.status !== "pending" && plan.status !== "approved") {
      throw new ServiceError("REVIEW_CONFLICT", `Plan ${planId} cannot be approved from status '${plan.status}'`);
    }
    // Never silently approve on a session other than the one about to execute.
    const source = this.project.sessions.get(plan.sessionId);
    const boundSessionId = options.sessionId ?? plan.sessionId;
    const target = this.sessions.get(boundSessionId);
    if (
      !source ||
      !target ||
      target.activeTurnId ||
      (boundSessionId !== plan.sessionId && this.sessions.has(plan.sessionId)) ||
      target.worktree?.id !== source.worktreeId ||
      target.profile.id !== source.profileId ||
      target.model !== source.model ||
      target.permissionMode !== this.currentMode(source) ||
      (target.threadId && target.threadId !== plan.threadId)
    ) {
      throw new ServiceError("REVIEW_CONFLICT", "Plan requires an idle, compatible session in its original thread");
    }
    const now = new Date().toISOString();
    const scope: PlanApprovalScope = {
      projectId: plan.projectId ?? this.project.projectId,
      ...(plan.threadId ? { threadId: plan.threadId } : {}),
      sessionId: boundSessionId,
      taskId: plan.taskId ?? `task-${plan.turnId.slice(0, 12)}`,
      planId: plan.planId,
      revision: currentRev,
      planDigest: plan.planDigest ?? computePlanDigest(plan),
      taskPromptDigest: plan.taskPromptDigest ?? "",
      approvedAt: now,
      approvedBy: options.approvedBy || os.userInfo().username || "user",
    };
    this.project.commit({
      requestId: `plan/${planId}/rev-${currentRev}/approve-${randomUUID().slice(0, 8)}`,
      type: "PlanDecided",
      data: {
        planId,
        decision: "approved",
        decidedAt: now,
        decidedBy: scope.approvedBy,
        ...(options.reason ? { reason: options.reason } : {}),
        approvalScope: scope,
      },
    });
    const updated = this.project.plans.get(planId)!;
    this.plans.set(planId, updated);
    target.threadId ??= plan.threadId;
    return { ...updated };
  }

  rejectPlan(planId: string, reason?: string, decidedBy?: string): ProposedPlan {
    this.project.assertHealthy();
    const plan = this.project.plans.get(planId);
    if (!plan) throw new ServiceError("INVALID_REQUEST", "Unknown planId: " + planId);
    const now = new Date().toISOString();
    const currentRev = plan.revision ?? 1;
    const actor = decidedBy || os.userInfo().username || "user";
    this.project.commit({
      requestId: `plan/${planId}/rev-${currentRev}/reject-${randomUUID().slice(0, 8)}`,
      type: "PlanDecided",
      data: {
        planId,
        decision: "rejected",
        decidedAt: now,
        decidedBy: actor,
        ...(reason ? { reason } : {}),
      },
    });
    const updated = this.project.plans.get(planId)!;
    this.plans.set(planId, updated);
    return { ...updated };
  }

  revisePlan(planId: string, steps: PlanStepInput[], summary?: string, title?: string): ProposedPlan {
    this.project.assertHealthy();
    const existing = this.project.plans.get(planId);
    if (!existing) throw new ServiceError("INVALID_REQUEST", "Unknown planId: " + planId);
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new ServiceError("INVALID_REQUEST", "Revised plan must contain at least one step");
    }
    const now = new Date().toISOString();
    const nextRev = (existing.revision ?? 1) + 1;
    const nextTitle = typeof title === "string" && title.trim() ? title.trim() : existing.title;
    const nextSummary = typeof summary === "string" && summary.trim() ? summary.trim() : existing.summary;
    const nextSteps = steps.map((s, i) => ({
      id: s.id || `step-${i + 1}`,
      description: String(s.description || "").trim(),
      ...(s.targetFiles ? { targetFiles: s.targetFiles } : {}),
    }));
    const nextDigest = computePlanDigest({ title: nextTitle, summary: nextSummary, steps: nextSteps });
    const prevHistory: ProposedPlanRevision[] =
      existing.revisions && existing.revisions.length > 0
        ? existing.revisions.map(r => ({ ...r, steps: r.steps.map(s => ({ ...s })) }))
        : [
            {
              revision: existing.revision ?? 1,
              title: existing.title,
              summary: existing.summary,
              steps: existing.steps.map(s => ({ ...s })),
              planDigest: existing.planDigest ?? computePlanDigest(existing),
              createdAt: existing.createdAt,
            },
          ];
    prevHistory.push({
      revision: nextRev,
      title: nextTitle,
      summary: nextSummary,
      steps: nextSteps.map(s => ({ ...s })),
      planDigest: nextDigest,
      createdAt: now,
    });
    const revised: ProposedPlan = {
      ...existing,
      revision: nextRev,
      title: nextTitle,
      summary: nextSummary,
      steps: nextSteps,
      revisions: prevHistory,
      planDigest: nextDigest,
      status: "pending",
      decidedAt: undefined,
      decidedBy: undefined,
      approvalScope: undefined,
      reason: undefined,
    };
    this.project.commit({
      requestId: `plan/${planId}/rev-${nextRev}`,
      type: "PlanProposed",
      data: { plan: revised },
    });
    const updated = this.project.plans.get(planId)!;
    this.plans.set(planId, updated);
    this.emitEvent({
      type: "plan.proposed",
      sessionId: updated.sessionId,
      turnId: updated.turnId,
      plan: updated,
    });
    return { ...updated };
  }

  /** The session is in the journal, or is just being started. It need not be live: a lease can wait for its next start. */
  acquireLease(sessionId: string, clientId: string): ThreadLease {
    if (!this.project.sessions.has(sessionId) && !this.sessions.has(sessionId)) {
      throw new ServiceError("INVALID_REQUEST", "Unknown session: " + sessionId);
    }
    let map = this.leases.get(sessionId);
    if (!map) {
      map = new Map();
      this.leases.set(sessionId, map);
    }
    const existing = map.get(clientId);
    if (existing) return existing;
    const lease: ThreadLease = {
      leaseId: randomUUID(),
      sessionId,
      clientId,
      acquiredAt: new Date().toISOString(),
    };
    map.set(clientId, lease);
    return lease;
  }

  releaseLease(sessionId: string, clientId: string): { released: boolean; remainingLeases: number } {
    const map = this.leases.get(sessionId);
    if (!map) return { released: false, remainingLeases: 0 };
    const released = map.delete(clientId);
    if (map.size === 0) this.leases.delete(sessionId);
    return { released, remainingLeases: map.size };
  }

  /**
   * For a client that has gone. It ends no approval: a window that is loaded again comes back as another client, and until
   * then the request waits. It is the token of the host that lets a client answer, not a lease or who sent the turn.
   */
  releaseClientLeases(clientId: string): void {
    for (const sessionId of [...this.leases.keys()]) this.releaseLease(sessionId, clientId);
  }

  async cancelTurn(sessionId: string, turnId?: string, timeoutMs = 4000) {
    const live = this.sessions.get(sessionId);
    if (!live) {
      throw new ServiceError("HARNESS_UNAVAILABLE", "No active live session: " + sessionId);
    }
    const targetTurn = turnId || live.activeTurnId;
    if (!targetTurn) {
      return { sessionId, status: "idle" as const };
    }
    this.revokePendingApprovals({ sessionId }, "Turn cancelled by user");
    await live.transport.cancelTurn(targetTurn);
    let settled = false;
    if (live.activeTurnPromise) {
      let timer: NodeJS.Timeout | undefined;
      settled = await Promise.race([
        live.activeTurnPromise.then(
          () => true,
          () => true,
        ),
        new Promise<boolean>(r => {
          timer = setTimeout(() => r(false), Math.max(50, timeoutMs));
        }),
      ]);
      // Otherwise it would keep a process that has nothing else to do alive.
      clearTimeout(timer);
    } else {
      settled = true;
    }
    if (!settled) {
      const error = "Transport did not confirm turn stop within timeout";
      if (!this.project.turns.get(targetTurn)?.outcome) {
        const emptyDigest = this.project.put(Buffer.from("", "utf8"));
        this.project.commit({
          requestId: `turn/${targetTurn}/complete`,
          type: "TurnCompleted",
          data: {
            sessionId: live.sessionId,
            turnId: targetTurn,
            outcome: "stop_unconfirmed",
            responseDigest: emptyDigest,
            wireStreamId: live.sessionId,
            error,
          },
        });
        // The turn may never end. If it does, its result replaces this one.
        if (live.activeTurn?.turnId === targetTurn) {
          this.turnEnded(live, live.activeTurn, {
            turnId: targetTurn,
            outcome: "stop_unconfirmed",
            ...live.activeTurn.text.read(),
            error,
            requestedModel: live.requestedModel,
            resolvedModel: null,
          });
        }
      }
      return {
        sessionId,
        turnId: targetTurn,
        outcome: "stop_unconfirmed" as TurnOutcome,
      };
    }
    return {
      sessionId,
      turnId: targetTurn,
      outcome: this.project.turns.get(targetTurn)?.outcome ?? "cancelled",
    };
  }

  readWire(sessionId: string, afterSeq = 0, limit = 200): WireRecord[] {
    const file = this.wireFile(sessionId);
    const lines = [olderWireLog(file), file]
      .filter(part => fs.existsSync(part))
      .flatMap(part => fs.readFileSync(part, "utf8").split(/\r?\n/))
      .filter(Boolean);
    const out: WireRecord[] = [];
    for (const line of lines) {
      try {
        const rec = JSON.parse(line) as WireRecord;
        // Two old sessions whose IDs differ only in case can share the file.
        if (rec.sessionId === sessionId && rec.seq > afterSeq) {
          out.push(rec);
          if (out.length >= limit) break;
        }
      } catch {
        // Skip a torn or partial line (the file may be written while it is read).
      }
    }
    return out;
  }

  /**
   * Closes a session that is no longer needed and waits for the end of its agent. A turn that still runs is cancelled. The
   * journal and the wire log keep the session.
   */
  async closeSession(sessionId: string): Promise<void> {
    const live = this.sessions.get(sessionId);
    if (live) await (live.closing ??= this.endSession(live, "Session closed", true));
  }

  /** For a client that has started a session and does not need it: work that it does not know of is not broken off. */
  async closeIdleSession(sessionId: string): Promise<{ closed: boolean }> {
    const live = this.sessions.get(sessionId);
    if (!live) return { closed: false };
    if (live.activeTurnId || live.turnQueue.length) {
      throw new ServiceError("ATTEMPT_ACTIVE", "The session has a turn that runs or waits: " + sessionId);
    }
    await this.closeSession(sessionId);
    return { closed: true };
  }

  private async endSession(live: LiveSession, reason: string, cancelTurn: boolean): Promise<void> {
    const { sessionId } = live;
    revokeScienceAccess(live.transport);
    const waiting = live.turnQueue.splice(0);
    if (waiting.length) this.queueChanged(live);
    for (const { input } of waiting) this.notSent(live, input, reason);
    this.revokePendingApprovals({ sessionId }, reason);
    if (cancelTurn && live.activeTurnId && live.activeTurnPromise) {
      // Only the end of the turn counts: an agent that hangs never confirms the cancel, and it is ended below in any case.
      live.transport.cancelTurn(live.activeTurnId).catch(() => {});
      await ended(live.activeTurnPromise, TURN_END_LIMIT_MS);
    }
    await closeAgent(live.transport, sessionId);
    // Without its agent the turn ends too, and the journal must get that before the project closes.
    if (live.activeTurnPromise) await ended(live.activeTurnPromise, TURN_END_LIMIT_MS);
    // What the agent has asked for in the meantime.
    this.revokePendingApprovals({ sessionId }, reason);
    await live.reviewFolder?.remove();
    this.sessions.delete(sessionId);
    this.leases.delete(sessionId);
  }

  async closeAll() {
    this.revokePendingApprovals({}, "Project closing");
    for (const live of this.sessions.values()) {
      await (live.closing ??= this.endSession(live, "Project closing", false));
    }
  }
}
