import {
  bindingId,
  PERMISSION_RANK,
  ServiceError,
  validatePermissionMode,
  type ApprovalDecision,
  type AttemptOutcome,
  type Decision,
  type EventRecord,
  type FrozenFileEntry,
  type FrozenSnapshot,
  type HarnessCapabilities,
  type HarnessTransportKind,
  type InboxItem,
  type LogChunkRef,
  type PermissionMode,
  type Receipt,
  type ResultManifest,
  type SandboxGrant,
  type SandboxReport,
  type TokenUsage,
  type TurnOutcome,
} from "../../contracts/src/index.ts";

export type SessionRecord = {
  sessionId: string;
  profileId: string;
  provider: string;
  model: string | null;
  permissionMode: PermissionMode;
  parentSessionId: string | null;
  effectiveTransport: HarnessTransportKind;
  capabilities: HarnessCapabilities;
  cliVersion: string | null;
  bridgeVersion: string | null;
};

export type TurnRecord = {
  turnId: string;
  sessionId: string;
  promptDigest: string;
  pinnedModel: string | null;
  outcome?: TurnOutcome;
  responseDigest?: string;
  wireStreamId?: string;
  usage?: TokenUsage;
  error?: string;
};

export type ApprovalRecord = {
  approvalId: string;
  sessionId: string;
  turnId: string;
  toolName: string;
  summary: string;
  permissionMode: PermissionMode;
  decision?: ApprovalDecision;
  reason?: string;
};

export function enforcePermissionCeiling(
  parentMode: PermissionMode,
  requestedMode: PermissionMode,
): PermissionMode {
  if (PERMISSION_RANK[requestedMode] > PERMISSION_RANK[parentMode]) {
    throw new ServiceError(
      "SANDBOX_DENIED",
      `Delegated permission mode '${requestedMode}' exceeds parent mode '${parentMode}'`,
      { parentMode, requestedMode },
    );
  }
  return requestedMode;
}

export type JobRecord = {
  target: string;
  source: string;
  environment: string;
  snapshot?: FrozenSnapshot;
  grant?: SandboxGrant;
  sandbox?: SandboxReport;
  runtime?: string;
};

export type AttemptTerminalRecord = {
  outcome: AttemptOutcome;
  exitCode: number | null;
  signal: string | null;
  reason: string;
  limitExceeded?: string;
  sandbox?: SandboxReport;
  outputs?: FrozenFileEntry[];
};

export type ProjectState = {
  projectId: string;
  events: EventRecord[];
  target: string;
  accepted: string | null;
  jobs: Map<string, JobRecord>;
  results: Map<string, ResultManifest>;
  terminals: Map<string, AttemptTerminalRecord>;
  chunks: Map<string, LogChunkRef[]>;
  decisions: Map<string, Decision>;
  reviews: Map<string, Receipt>;
  requests: Map<string, EventRecord>;
  sessions: Map<string, SessionRecord>;
  turns: Map<string, TurnRecord>;
  approvals: Map<string, ApprovalRecord>;
};

export function createProjectState(projectId: string): ProjectState {
  return {
    projectId,
    events: [],
    target: "",
    accepted: null,
    jobs: new Map(),
    results: new Map(),
    terminals: new Map(),
    chunks: new Map(),
    decisions: new Map(),
    reviews: new Map(),
    requests: new Map(),
    sessions: new Map(),
    turns: new Map(),
    approvals: new Map(),
  };
}

export function receiptFromEvent(projectId: string, e: EventRecord): Receipt {
  if (e.type !== "Accepted" && e.type !== "Rejected") {
    throw new ServiceError("REQUEST_ID_REUSED", "ID belongs to another operation");
  }
  return {
    projectId,
    bindingId,
    requestId: e.requestId,
    seq: e.seq,
    eventId: e.schema === 2 ? e.eventId : projectId + "/" + e.seq,
    actor: e.schema === 2 ? e.actor : null,
    decision: e.type,
    candidate: String(e.data.attempt),
    ...(typeof e.data.reason === "string" ? { reason: e.data.reason } : {}),
  };
}

const VALID_OUTCOMES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "unknown",
]);
const VALID_TURN_OUTCOMES: ReadonlySet<string> = new Set(["completed", "cancelled", "failed"]);
const VALID_APPROVAL_DECISIONS: ReadonlySet<string> = new Set([
  "allow-once",
  "allow-session",
  "deny",
  "revoked",
]);

export function validateDomainEvent(
  state: ProjectState,
  e: EventRecord,
  resolvedManifest?: ResultManifest,
): void {
  const d = e.data;
  switch (e.type) {
    case "TargetChanged":
      break;
    case "RunRequested": {
      const attempt = String(d.attempt);
      if (state.jobs.has(attempt)) {
        const terminal = state.terminals.get(attempt);
        if (terminal?.outcome === "unknown") {
          throw new ServiceError(
            "ATTEMPT_UNCERTAIN",
            "Attempt already exists with unknown outcome; choose a new attempt ID",
          );
        }
        throw new ServiceError("ATTEMPT_ACTIVE", "Attempt already exists");
      }
      break;
    }
    case "AttemptChunkCommitted": {
      const attempt = String(d.attempt);
      if (!state.jobs.has(attempt)) {
        throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown attempt for log chunk: " + attempt);
      }
      if (state.terminals.has(attempt)) {
        throw new ServiceError("INVALID_REQUEST", "Cannot append chunks after terminal event");
      }
      const stream = d.stream;
      const chunkIndex = d.chunkIndex;
      const byteOffset = d.byteOffset;
      const byteLength = d.byteLength;
      if (
        (stream !== "stdout" && stream !== "stderr") ||
        typeof chunkIndex !== "number" ||
        !Number.isInteger(chunkIndex) ||
        chunkIndex < 0 ||
        typeof byteOffset !== "number" ||
        !Number.isSafeInteger(byteOffset) ||
        byteOffset < 0 ||
        typeof byteLength !== "number" ||
        !Number.isSafeInteger(byteLength) ||
        byteLength < 0
      ) {
        throw new ServiceError("INVALID_REQUEST", "Invalid log chunk metadata");
      }
      const existing = (state.chunks.get(attempt) ?? []).filter(c => c.stream === stream);
      const expectedIndex = existing.length;
      const expectedOffset = existing.reduce((sum, c) => sum + c.byteLength, 0);
      if (chunkIndex !== expectedIndex || byteOffset !== expectedOffset) {
        throw new ServiceError("INVALID_REQUEST", "Non-contiguous log chunk sequence");
      }
      break;
    }
    case "AttemptTerminal": {
      const attempt = String(d.attempt);
      if (!state.jobs.has(attempt)) {
        throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown attempt for terminal event: " + attempt);
      }
      if (state.terminals.has(attempt)) {
        throw new ServiceError("INVALID_REQUEST", "Attempt already has a terminal outcome");
      }
      if (typeof d.outcome !== "string" || !VALID_OUTCOMES.has(d.outcome)) {
        throw new ServiceError("INVALID_REQUEST", "Invalid attempt outcome");
      }
      break;
    }
    case "ResultCommitted": {
      const m = resolvedManifest;
      if (!m) throw Error("Missing resolved manifest");
      const job = state.jobs.get(m.attempt.attemptId);
      if (
        !job ||
        state.results.has(m.attempt.attemptId) ||
        m.schema !== 1 ||
        job.target !== m.attempt.inputRevision ||
        job.source !== m.attempt.source ||
        job.environment !== m.attempt.environment
      ) {
        throw Error("Manifest disagrees with attempt");
      }
      if (
        !Number.isFinite(m.period) ||
        !m.checks.length ||
        !m.checks.every(c => typeof c.passed === "boolean" && Number.isFinite(c.observed))
      ) {
        throw Error("Invalid scientific result");
      }
      break;
    }
    case "Accepted":
    case "Rejected": {
      const attempt = String(d.attempt);
      const result = state.results.get(attempt);
      if (
        !result ||
        d.expectedAccepted !== state.accepted ||
        d.expectedTarget !== state.target ||
        state.decisions.has(attempt)
      ) {
        throw new ServiceError("REVIEW_CONFLICT", "Review conflict", {
          projectId: state.projectId,
          bindingId,
          target: state.target,
          accepted: state.accepted,
          sequence: state.events.length,
          candidate: attempt,
          review: state.reviews.get(attempt) ?? (result ? "pending" : null),
        });
      }
      if (
        e.type === "Accepted" &&
        (result.attempt.inputRevision !== state.target || result.checks.some(c => !c.passed))
      ) {
        throw new ServiceError("CANDIDATE_INELIGIBLE", "Stale or failed candidate");
      }
      break;
    }
    case "SessionStarted": {
      const sessionId = String(d.sessionId || "");
      if (!sessionId || state.sessions.has(sessionId)) {
        throw new ServiceError("INVALID_REQUEST", "Duplicate or missing sessionId");
      }
      const mode = validatePermissionMode(d.permissionMode);
      const parentId = typeof d.parentSessionId === "string" ? d.parentSessionId : null;
      if (parentId) {
        const parent = state.sessions.get(parentId);
        if (!parent) throw new ServiceError("INVALID_REQUEST", "Unknown parent session: " + parentId);
        enforcePermissionCeiling(parent.permissionMode, mode);
      }
      break;
    }
    case "TurnStarted": {
      const sessionId = String(d.sessionId || "");
      const turnId = String(d.turnId || "");
      const session = state.sessions.get(sessionId);
      if (!session) throw new ServiceError("INVALID_REQUEST", "Unknown session: " + sessionId);
      if (!turnId || state.turns.has(turnId)) {
        throw new ServiceError("INVALID_REQUEST", "Duplicate or missing turnId");
      }
      const pinnedModel = typeof d.pinnedModel === "string" ? d.pinnedModel : null;
      if (session.model && pinnedModel && pinnedModel !== session.model) {
        throw new ServiceError(
          "MODEL_PIN_VIOLATION",
          `Session model is pinned to '${session.model}'; cannot switch silently to '${pinnedModel}'`,
          { sessionId, pinnedModel: session.model, requestedModel: pinnedModel },
        );
      }
      break;
    }
    case "ApprovalRequested": {
      const sessionId = String(d.sessionId || "");
      const turnId = String(d.turnId || "");
      const approvalId = String(d.approvalId || "");
      if (!state.sessions.has(sessionId) || !state.turns.has(turnId)) {
        throw new ServiceError("INVALID_REQUEST", "Unknown session or turn for approval");
      }
      if (!approvalId || state.approvals.has(approvalId)) {
        throw new ServiceError("INVALID_REQUEST", "Duplicate or missing approvalId");
      }
      break;
    }
    case "ApprovalResolved": {
      const approvalId = String(d.approvalId || "");
      const existing = state.approvals.get(approvalId);
      if (!existing) throw new ServiceError("INVALID_REQUEST", "Unknown approvalId: " + approvalId);
      if (existing.decision) {
        throw new ServiceError("REVIEW_CONFLICT", "Approval already resolved: " + approvalId, {
          approvalId,
          decision: existing.decision,
        });
      }
      if (typeof d.decision !== "string" || !VALID_APPROVAL_DECISIONS.has(d.decision)) {
        throw new ServiceError("INVALID_REQUEST", "Invalid approval decision");
      }
      break;
    }
    case "TurnCompleted": {
      const turnId = String(d.turnId || "");
      const existing = state.turns.get(turnId);
      if (!existing) throw new ServiceError("INVALID_REQUEST", "Unknown turnId: " + turnId);
      if (existing.outcome) throw new ServiceError("INVALID_REQUEST", "Turn already completed");
      if (typeof d.outcome !== "string" || !VALID_TURN_OUTCOMES.has(d.outcome)) {
        throw new ServiceError("INVALID_REQUEST", "Invalid turn outcome");
      }
      break;
    }
    default:
      throw Error("Unknown event type " + e.type);
  }
}

export function applyDomainEvent(
  state: ProjectState,
  e: EventRecord,
  resolvedManifest?: ResultManifest,
): void {
  const d = e.data;
  if (e.type === "TargetChanged") {
    state.target = String(d.target);
  } else if (e.type === "RunRequested") {
    const record: JobRecord = {
      target: String(d.target),
      source: String(d.source),
      environment: String(d.environment),
    };
    if (d.snapshot) record.snapshot = d.snapshot as FrozenSnapshot;
    if (d.grant) record.grant = d.grant as SandboxGrant;
    if (d.sandbox) record.sandbox = d.sandbox as SandboxReport;
    if (typeof d.runtime === "string") record.runtime = d.runtime;
    state.jobs.set(String(d.attempt), record);
  } else if (e.type === "AttemptChunkCommitted") {
    const attempt = String(d.attempt);
    const list = state.chunks.get(attempt) ?? [];
    list.push({
      stream: d.stream as "stdout" | "stderr",
      chunkIndex: Number(d.chunkIndex),
      byteOffset: Number(d.byteOffset),
      byteLength: Number(d.byteLength),
      digest: String(d.digest),
    });
    state.chunks.set(attempt, list);
  } else if (e.type === "AttemptTerminal") {
    const attempt = String(d.attempt);
    const term: AttemptTerminalRecord = {
      outcome: d.outcome as AttemptOutcome,
      exitCode: typeof d.exitCode === "number" ? d.exitCode : null,
      signal: typeof d.signal === "string" ? d.signal : null,
      reason: typeof d.reason === "string" ? d.reason : "",
    };
    if (typeof d.limitExceeded === "string") term.limitExceeded = d.limitExceeded;
    if (d.sandbox) term.sandbox = d.sandbox as SandboxReport;
    if (Array.isArray(d.outputs)) term.outputs = d.outputs as FrozenFileEntry[];
    state.terminals.set(attempt, term);
  } else if (e.type === "ResultCommitted" && resolvedManifest) {
    state.results.set(resolvedManifest.attempt.attemptId, resolvedManifest);
  } else if (e.type === "Accepted" || e.type === "Rejected") {
    const attempt = String(d.attempt);
    state.decisions.set(attempt, e.type);
    state.reviews.set(attempt, receiptFromEvent(state.projectId, e));
    if (e.type === "Accepted") state.accepted = attempt;
  } else if (e.type === "SessionStarted") {
    const sessionId = String(d.sessionId);
    state.sessions.set(sessionId, {
      sessionId,
      profileId: String(d.profileId),
      provider: String(d.provider ?? d.profileId),
      model: typeof d.model === "string" ? d.model : null,
      permissionMode: validatePermissionMode(d.permissionMode),
      parentSessionId: typeof d.parentSessionId === "string" ? d.parentSessionId : null,
      effectiveTransport: (d.effectiveTransport as HarnessTransportKind) ?? "acp",
      capabilities: d.capabilities as HarnessCapabilities,
      cliVersion: typeof d.cliVersion === "string" ? d.cliVersion : null,
      bridgeVersion: typeof d.bridgeVersion === "string" ? d.bridgeVersion : null,
    });
  } else if (e.type === "TurnStarted") {
    const turnId = String(d.turnId);
    state.turns.set(turnId, {
      turnId,
      sessionId: String(d.sessionId),
      promptDigest: String(d.promptDigest),
      pinnedModel: typeof d.pinnedModel === "string" ? d.pinnedModel : null,
    });
  } else if (e.type === "ApprovalRequested") {
    const approvalId = String(d.approvalId);
    state.approvals.set(approvalId, {
      approvalId,
      sessionId: String(d.sessionId),
      turnId: String(d.turnId),
      toolName: String(d.toolName ?? "tool"),
      summary: String(d.summary ?? ""),
      permissionMode: validatePermissionMode(d.permissionMode),
    });
  } else if (e.type === "ApprovalResolved") {
    const existing = state.approvals.get(String(d.approvalId));
    if (existing) {
      existing.decision = d.decision as ApprovalDecision;
      if (typeof d.reason === "string") existing.reason = d.reason;
    }
  } else if (e.type === "TurnCompleted") {
    const existing = state.turns.get(String(d.turnId));
    if (existing) {
      existing.outcome = d.outcome as TurnOutcome;
      if (typeof d.responseDigest === "string") existing.responseDigest = d.responseDigest;
      if (typeof d.wireStreamId === "string") existing.wireStreamId = d.wireStreamId;
      if (d.usage) existing.usage = d.usage as TokenUsage;
      if (typeof d.error === "string") existing.error = d.error;
    }
  }
  state.events.push(e);
  state.requests.set(e.requestId, e);
}

export function listPendingInboxItems(state: ProjectState, projectRoot: string): InboxItem[] {
  const items: InboxItem[] = [];
  for (const a of state.approvals.values()) {
    if (!a.decision) {
      items.push({
        id: `approval:${a.approvalId}`,
        kind: "approval",
        projectId: state.projectId,
        projectRoot,
        summary: `${a.toolName}: ${a.summary}`,
        payload: {
          approvalId: a.approvalId,
          sessionId: a.sessionId,
          turnId: a.turnId,
          toolName: a.toolName,
          permissionMode: a.permissionMode,
        },
      });
    }
  }
  for (const [id, result] of state.results.entries()) {
    if (!state.decisions.has(id)) {
      const job = state.jobs.get(id);
      const freshness = job?.target === state.target ? "current" : "stale";
      items.push({
        id: `review:${id}`,
        kind: "review",
        projectId: state.projectId,
        projectRoot,
        summary: `Candidate ${id} (${freshness}) awaiting review`,
        payload: {
          candidate: id,
          bindingId,
          freshness,
          period: result.period,
          checksPassed: result.checks.every(c => c.passed),
        },
      });
    }
  }
  return items;
}

export function buildProjectSummary(state: ProjectState) {
  return {
    projectId: state.projectId,
    bindingId,
    sequence: state.events.length,
    target: state.target,
    accepted: state.accepted,
    attempts: [...state.jobs].map(([id, j]) => {
      const r = state.results.get(id);
      const t = state.terminals.get(id);
      const execution = r ? "complete" : t?.outcome ?? "incomplete";
      return {
        id,
        execution,
        freshness: j.target === state.target ? "current" : "stale",
        review: state.decisions.get(id) ?? (r ? "pending" : null),
        receipt: state.reviews.get(id) ?? null,
        published: state.accepted === id,
        period: r?.period,
        artifact: r?.artifact,
        checks: r?.checks,
        ...(t ? { terminal: t } : {}),
        ...(j.snapshot ? { snapshot: j.snapshot } : {}),
        ...(j.sandbox ? { sandbox: j.sandbox } : {}),
      };
    }),
  };
}
