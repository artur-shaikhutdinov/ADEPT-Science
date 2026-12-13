import {
  adversarialReviewSchema,
  bindingId as defaultBindingId,
  bindingIdSchema,
  GRAPH_EDGE_KINDS,
  GRAPH_NODE_KINDS,
  objectionDecisionSchema,
  PERMISSION_RANK,
  ServiceError,
  validatePermissionMode,
  verificationCheckSchema,
  type AdversarialReview,
  type ApprovalDecision,
  type AttemptOutcome,
  type BindingRevision,
  type BindingState,
  type ComparisonAttemptSide,
  type ComparisonReport,
  type Decision,
  type EventRecord,
  type FrozenFileEntry,
  type FrozenSnapshot,
  type GraphEdge,
  type GraphEdgeKind,
  type GraphNode,
  type GraphNodeKind,
  type GraphSnapshot,
  type HarnessCapabilities,
  type HarnessTransportKind,
  type InboxItem,
  type LineageChain,
  type LogChunkRef,
  type PermissionMode,
  type Receipt,
  type ResultManifest,
  type ReviewObjection,
  type SandboxGrant,
  type SandboxReport,
  type TokenUsage,
  type TurnOutcome,
  type VerificationCheck,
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
  bindingId: string;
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
  // V-04 canonical research graph & multi-binding state
  bindings: Map<string, BindingState>;
  verifications: Map<string, VerificationCheck[]>;
  adversarialReviews: Map<string, AdversarialReview>;
  objections: Map<string, ReviewObjection>;
  nodes: Map<string, GraphNode>;
  edges: Map<string, GraphEdge>;
  resultMeta: Map<string, { ts?: string; seq: number }>;
};

const VALID_NODE_KINDS: ReadonlySet<string> = new Set(GRAPH_NODE_KINDS);
const VALID_EDGE_KINDS: ReadonlySet<string> = new Set(GRAPH_EDGE_KINDS);

function ensureBinding(state: ProjectState, bId: string, label?: string): BindingState {
  let b = state.bindings.get(bId);
  if (!b) {
    b = {
      bindingId: bId,
      label: label || bId,
      target: "",
      accepted: null,
      revisions: [],
      decisions: {},
      reviews: {},
    };
    state.bindings.set(bId, b);
  } else if (label) {
    b.label = label;
  }
  return b;
}

function upsertNode(
  state: ProjectState,
  seq: number,
  node: Omit<GraphNode, "createdSeq" | "updatedSeq">,
) {
  const prev = state.nodes.get(node.id);
  state.nodes.set(node.id, {
    ...node,
    createdSeq: prev ? prev.createdSeq : seq,
    updatedSeq: seq,
  });
}

function addEdge(
  state: ProjectState,
  seq: number,
  kind: GraphEdgeKind,
  from: string,
  to: string,
  data?: Record<string, unknown>,
) {
  const id = `${kind}:${from}->${to}`;
  state.edges.set(id, { id, kind, from, to, createdSeq: seq, ...(data ? { data } : {}) });
}

export function createProjectState(projectId: string): ProjectState {
  const state: ProjectState = {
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
    bindings: new Map(),
    verifications: new Map(),
    adversarialReviews: new Map(),
    objections: new Map(),
    nodes: new Map(),
    edges: new Map(),
    resultMeta: new Map(),
  };
  upsertNode(state, 0, {
    id: `project:${projectId}`,
    kind: "project",
    label: projectId,
    data: { projectId },
  });
  return state;
}

export function receiptFromEvent(projectId: string, e: EventRecord): Receipt {
  if (e.type !== "Accepted" && e.type !== "Rejected") {
    throw new ServiceError("REQUEST_ID_REUSED", "ID belongs to another operation");
  }
  const bId = typeof e.data.bindingId === "string" && e.data.bindingId ? e.data.bindingId : defaultBindingId;
  return {
    projectId,
    bindingId: bId,
    requestId: e.requestId,
    seq: e.seq,
    eventId: e.schema === 2 ? e.eventId : projectId + "/" + e.seq,
    actor: e.schema === 2 ? e.actor : null,
    decision: e.type,
    candidate: String(e.data.attempt),
    ...(typeof e.data.reason === "string" ? { reason: e.data.reason } : {}),
  };
}

export function combinedChecksForAttempt(state: ProjectState, attemptId: string) {
  const result = state.results.get(attemptId);
  const manifestChecks = (result?.checks ?? []).map(c => ({
    name: c.name,
    engine: "manifest",
    criterion: c.criterion,
    observed: c.observed as number | string,
    passed: c.passed,
    blocking: true,
  }));
  const recorded = (state.verifications.get(attemptId) ?? []).map(v => ({
    name: v.name,
    engine: v.engine,
    criterion: v.criterion,
    observed: v.observed,
    passed: v.passed,
    blocking: v.blocking,
    sourceDigest: v.sourceDigest,
  }));
  return [...manifestChecks, ...recorded];
}

export function openBlockingObjectionsForAttempt(state: ProjectState, attemptId: string): ReviewObjection[] {
  const out: ReviewObjection[] = [];
  for (const obj of state.objections.values()) {
    if (obj.targetAttempt === attemptId && obj.severity === "blocking" && obj.status === "open") {
      out.push(obj);
    }
  }
  return out;
}

export function evaluateCandidateEligibility(
  state: ProjectState,
  attemptId: string,
  bId?: string,
): {
  eligible: boolean;
  freshness: "current" | "stale" | "unknown";
  reasons: Array<"stale" | "failed_checks" | "open_blocking_objections" | "rejected_by_review">;
  failedChecks: Array<{ name: string; engine: string; criterion: string; observed: number | string }>;
  openObjections: ReviewObjection[];
} {
  const job = state.jobs.get(attemptId);
  const result = state.results.get(attemptId);
  const resolvedBindingId = bId ?? job?.bindingId ?? defaultBindingId;
  const binding = state.bindings.get(resolvedBindingId);
  const target = binding?.target ?? state.target;

  const freshness: "current" | "stale" | "unknown" =
    !result || !target ? "unknown" : result.attempt.inputRevision === target ? "current" : "stale";

  const checks = combinedChecksForAttempt(state, attemptId);
  const failedChecks = checks
    .filter(c => c.blocking && !c.passed)
    .map(c => ({ name: c.name, engine: c.engine, criterion: c.criterion, observed: c.observed }));

  const openObjections = openBlockingObjectionsForAttempt(state, attemptId);

  const attemptReviews = [...state.adversarialReviews.values()]
    .filter(r => r.attempt === attemptId && r.bindingId === resolvedBindingId)
    .sort((a, b) => a.seq - b.seq);
  const latestReview = attemptReviews.at(-1);
  const rejectedByReview = latestReview?.verdict === "reject";

  const reasons: Array<"stale" | "failed_checks" | "open_blocking_objections" | "rejected_by_review"> = [];
  if (freshness !== "current") reasons.push("stale");
  if (failedChecks.length > 0) reasons.push("failed_checks");
  if (openObjections.length > 0) reasons.push("open_blocking_objections");
  if (rejectedByReview) reasons.push("rejected_by_review");

  return {
    eligible: Boolean(result) && reasons.length === 0,
    freshness,
    reasons,
    failedChecks,
    openObjections,
  };
}

const VALID_OUTCOMES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "unknown",
]);
const VALID_TURN_OUTCOMES: ReadonlySet<string> = new Set([
  "completed",
  "cancelled",
  "failed",
  "stop_unconfirmed",
]);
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
    case "BindingTargetChanged": {
      const parsed = bindingIdSchema.safeParse(d.bindingId);
      if (!parsed.success) {
        throw new ServiceError("INVALID_REQUEST", "Invalid bindingId in BindingTargetChanged");
      }
      if (typeof d.target !== "string" || !d.target) {
        throw new ServiceError("INVALID_REQUEST", "Missing target digest in BindingTargetChanged");
      }
      break;
    }
    case "RunRequested": {
      const attempt = String(d.attempt);
      if (d.bindingId !== undefined && !bindingIdSchema.safeParse(d.bindingId).success) {
        throw new ServiceError("INVALID_REQUEST", "Invalid bindingId in RunRequested");
      }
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
    case "VerificationRecorded": {
      const parsed = verificationCheckSchema.safeParse(d.check);
      if (!parsed.success) {
        throw new ServiceError("INVALID_REQUEST", "Invalid VerificationCheck payload", parsed.error.issues);
      }
      const check = parsed.data;
      if (!state.jobs.has(check.targetAttempt)) {
        throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown attempt for verification: " + check.targetAttempt);
      }
      const existing = state.verifications.get(check.targetAttempt) ?? [];
      if (existing.some(v => v.checkId === check.checkId)) {
        throw new ServiceError("INVALID_REQUEST", "Duplicate verification checkId: " + check.checkId);
      }
      break;
    }
    case "AdversarialReviewRecorded": {
      const parsed = adversarialReviewSchema.safeParse(d);
      if (!parsed.success) {
        throw new ServiceError("INVALID_REQUEST", "Invalid AdversarialReview payload", parsed.error.issues);
      }
      const rev = parsed.data;
      if (!state.results.has(rev.attempt)) {
        throw new ServiceError("ATTEMPT_NOT_FOUND", "Cannot review attempt without committed result: " + rev.attempt);
      }
      if (state.adversarialReviews.has(rev.reviewId)) {
        throw new ServiceError("INVALID_REQUEST", "Duplicate reviewId: " + rev.reviewId);
      }
      if (rev.origin === "harness_dispatch") {
        if (!rev.reviewerSessionId || !rev.reviewerTurnId || !rev.evidencePacketDigest) {
          throw new ServiceError(
            "INVALID_REQUEST",
            "harness_dispatch review requires reviewerSessionId, reviewerTurnId, and evidencePacketDigest",
          );
        }
      }
      for (const obj of rev.objections) {
        if (state.objections.has(obj.objectionId)) {
          throw new ServiceError("INVALID_REQUEST", "Duplicate objectionId: " + obj.objectionId);
        }
      }
      break;
    }
    case "ObjectionDecided": {
      const parsed = objectionDecisionSchema.safeParse(d);
      if (!parsed.success) {
        throw new ServiceError("INVALID_REQUEST", "Invalid ObjectionDecided payload", parsed.error.issues);
      }
      const dec = parsed.data;
      const existing = state.objections.get(dec.objectionId);
      if (!existing || existing.reviewId !== dec.reviewId) {
        throw new ServiceError("INVALID_REQUEST", "Unknown objectionId or reviewId mismatch: " + dec.objectionId);
      }
      if (existing.status !== "open") {
        throw new ServiceError("REVIEW_CONFLICT", "Objection already decided: " + dec.objectionId, {
          objectionId: dec.objectionId,
          status: existing.status,
          dispositionReason: existing.dispositionReason,
        });
      }
      if (dec.status === "waived" && !dec.reason.trim()) {
        throw new ServiceError("INVALID_REQUEST", "Waiving an objection requires a non-empty reason");
      }
      if (dec.resolvedByAttempt && !state.results.has(dec.resolvedByAttempt)) {
        throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown resolvedByAttempt: " + dec.resolvedByAttempt);
      }
      break;
    }
    case "GraphNodeUpserted": {
      const id = String(d.id || "");
      const kind = String(d.kind || "");
      const label = String(d.label || "");
      if (!id || !label || !VALID_NODE_KINDS.has(kind)) {
        throw new ServiceError("INVALID_REQUEST", "Invalid GraphNodeUpserted fields");
      }
      break;
    }
    case "GraphEdgeAdded": {
      const kind = String(d.kind || "");
      const from = String(d.from || "");
      const to = String(d.to || "");
      if (!VALID_EDGE_KINDS.has(kind) || !from || !to) {
        throw new ServiceError("INVALID_REQUEST", "Invalid GraphEdgeAdded fields");
      }
      if (!state.nodes.has(from) || !state.nodes.has(to)) {
        throw new ServiceError("INVALID_REQUEST", `Graph edge endpoints must exist (${from} -> ${to})`);
      }
      break;
    }
    case "Accepted":
    case "Rejected": {
      const attempt = String(d.attempt);
      const bId =
        typeof d.bindingId === "string" && d.bindingId ? d.bindingId : defaultBindingId;
      if (!bindingIdSchema.safeParse(bId).success) {
        throw new ServiceError("INVALID_REQUEST", "Invalid bindingId: " + bId);
      }
      const result = state.results.get(attempt);
      const binding = state.bindings.get(bId);
      const currentAccepted = binding ? binding.accepted : bId === defaultBindingId ? state.accepted : null;
      const currentTarget = binding ? binding.target : bId === defaultBindingId ? state.target : "";
      const alreadyDecided = binding
        ? Boolean(binding.decisions[attempt])
        : state.decisions.has(attempt);

      if (
        !result ||
        d.expectedAccepted !== currentAccepted ||
        d.expectedTarget !== currentTarget ||
        alreadyDecided
      ) {
        throw new ServiceError("REVIEW_CONFLICT", "Review conflict", {
          projectId: state.projectId,
          bindingId: bId,
          target: currentTarget,
          accepted: currentAccepted,
          sequence: state.events.length,
          candidate: attempt,
          review: (binding?.reviews[attempt] ?? state.reviews.get(attempt)) ?? (result ? "pending" : null),
        });
      }
      if (e.type === "Accepted") {
        const elig = evaluateCandidateEligibility(state, attempt, bId);
        if (!elig.eligible) {
          throw new ServiceError("CANDIDATE_INELIGIBLE", "Candidate blocked from normal acceptance: " + elig.reasons.join(", "), {
            bindingId: bId,
            candidate: attempt,
            reasons: elig.reasons,
            failedChecks: elig.failedChecks,
            openObjections: elig.openObjections.map(o => ({
              objectionId: o.objectionId,
              category: o.category,
              summary: o.summary,
            })),
          });
        }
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

function refreshBindingGraphFreshness(state: ProjectState, bId: string, seq: number) {
  const binding = state.bindings.get(bId);
  if (!binding) return;
  for (const [attemptId, job] of state.jobs.entries()) {
    if (job.bindingId !== bId) continue;
    const node = state.nodes.get(`attempt:${attemptId}`);
    if (node) {
      node.freshness = job.target === binding.target ? "current" : "stale";
      node.updatedSeq = seq;
    }
  }
}

export function applyDomainEvent(
  state: ProjectState,
  e: EventRecord,
  resolvedManifest?: ResultManifest,
): void {
  const d = e.data;
  if (e.type === "TargetChanged") {
    const target = String(d.target);
    state.target = target;
    const binding = ensureBinding(state, defaultBindingId, defaultBindingId);
    binding.target = target;
    upsertNode(state, e.seq, {
      id: `binding:${defaultBindingId}`,
      kind: "binding",
      label: binding.label,
      status: binding.accepted ? "published" : "unbound",
      digest: target,
      data: { bindingId: defaultBindingId, target, accepted: binding.accepted },
    });
    refreshBindingGraphFreshness(state, defaultBindingId, e.seq);
  } else if (e.type === "BindingTargetChanged") {
    const bId = String(d.bindingId);
    const target = String(d.target);
    const label = typeof d.label === "string" && d.label.trim() ? d.label.trim() : undefined;
    if (bId === defaultBindingId) state.target = target;
    const binding = ensureBinding(state, bId, label);
    binding.target = target;
    upsertNode(state, e.seq, {
      id: `binding:${bId}`,
      kind: "binding",
      label: binding.label,
      status: binding.accepted ? "published" : "unbound",
      digest: target,
      data: { bindingId: bId, target, accepted: binding.accepted },
    });
    refreshBindingGraphFreshness(state, bId, e.seq);
  } else if (e.type === "RunRequested") {
    const attempt = String(d.attempt);
    const bId = typeof d.bindingId === "string" && d.bindingId ? d.bindingId : defaultBindingId;
    const binding = ensureBinding(state, bId);
    const record: JobRecord = {
      bindingId: bId,
      target: String(d.target),
      source: String(d.source),
      environment: String(d.environment),
    };
    if (d.snapshot) record.snapshot = d.snapshot as FrozenSnapshot;
    if (d.grant) record.grant = d.grant as SandboxGrant;
    if (d.sandbox) record.sandbox = d.sandbox as SandboxReport;
    if (typeof d.runtime === "string") record.runtime = d.runtime;
    state.jobs.set(attempt, record);

    upsertNode(state, e.seq, {
      id: `attempt:${attempt}`,
      kind: "attempt",
      label: attempt,
      status: "running",
      freshness: record.target === binding.target ? "current" : "stale",
      digest: record.source,
      data: {
        attemptId: attempt,
        bindingId: bId,
        target: record.target,
        source: record.source,
        environment: record.environment,
      },
    });
    if (state.nodes.has(`binding:${bId}`)) {
      addEdge(state, e.seq, "targets", `attempt:${attempt}`, `binding:${bId}`);
    }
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
    const node = state.nodes.get(`attempt:${attempt}`);
    if (node) {
      node.status = term.outcome;
      node.updatedSeq = e.seq;
    }
  } else if (e.type === "ResultCommitted" && resolvedManifest) {
    const attemptId = resolvedManifest.attempt.attemptId;
    state.results.set(attemptId, resolvedManifest);
    const rawTs = (e as unknown as { ts?: unknown; at?: unknown }).ts ?? (e as unknown as { at?: unknown }).at;
    const ts = typeof rawTs === "string" && rawTs ? rawTs : undefined;
    state.resultMeta.set(attemptId, { ts, seq: e.seq });
    const job = state.jobs.get(attemptId);
    const bId = job?.bindingId ?? defaultBindingId;
    const binding = ensureBinding(state, bId);
    const freshness = resolvedManifest.attempt.inputRevision === binding.target ? "current" : "stale";

    upsertNode(state, e.seq, {
      id: `attempt:${attemptId}`,
      kind: "attempt",
      label: attemptId,
      status: "complete",
      freshness,
      digest: resolvedManifest.attempt.source,
      data: {
        attemptId,
        bindingId: bId,
        target: resolvedManifest.attempt.inputRevision,
        source: resolvedManifest.attempt.source,
        environment: resolvedManifest.attempt.environment,
        period: resolvedManifest.period,
        artifact: resolvedManifest.artifact,
      },
    });
    const artifactNodeId = `artifact:${resolvedManifest.artifact}`;
    upsertNode(state, e.seq, {
      id: artifactNodeId,
      kind: "artifact",
      label: `${attemptId} artifact`,
      digest: resolvedManifest.artifact,
      data: { digest: resolvedManifest.artifact, attemptId, bindingId: bId, period: resolvedManifest.period },
    });
    addEdge(state, e.seq, "producedBy", artifactNodeId, `attempt:${attemptId}`);

    for (let i = 0; i < resolvedManifest.checks.length; i++) {
      const c = resolvedManifest.checks[i];
      const checkNodeId = `check:${attemptId}:manifest-${i}`;
      upsertNode(state, e.seq, {
        id: checkNodeId,
        kind: "check",
        label: c.name,
        status: c.passed ? "passed" : "failed",
        data: { attemptId, bindingId: bId, engine: "manifest", ...c },
      });
      addEdge(state, e.seq, "verifies", checkNodeId, `attempt:${attemptId}`);
    }
  } else if (e.type === "VerificationRecorded") {
    const check = verificationCheckSchema.parse(d.check);
    const list = state.verifications.get(check.targetAttempt) ?? [];
    list.push(check);
    state.verifications.set(check.targetAttempt, list);
    // Supersede any redundant manifest-* mirror check node for the same attempt & check name
    const normName = check.name.trim().toLowerCase();
    const manifestPrefix = `check:${check.targetAttempt}:manifest-`;
    for (const [nodeId, existingNode] of state.nodes.entries()) {
      if (
        nodeId.startsWith(manifestPrefix) &&
        existingNode.kind === "check" &&
        existingNode.label.trim().toLowerCase() === normName &&
        (existingNode.data as Record<string, unknown> | undefined)?.engine === "manifest"
      ) {
        state.nodes.delete(nodeId);
        state.edges.delete(`verifies:${nodeId}->attempt:${check.targetAttempt}`);
      }
    }
    const checkNodeId = `check:${check.checkId}`;
    upsertNode(state, e.seq, {
      id: checkNodeId,
      kind: "check",
      label: check.name,
      status: check.passed ? "passed" : "failed",
      digest: check.sourceDigest,
      data: check as unknown as Record<string, unknown>,
    });
    addEdge(state, e.seq, "verifies", checkNodeId, `attempt:${check.targetAttempt}`);
  } else if (e.type === "AdversarialReviewRecorded") {
    const parsed = adversarialReviewSchema.parse(d);
    const rev: AdversarialReview = {
      reviewId: parsed.reviewId,
      attempt: parsed.attempt,
      bindingId: parsed.bindingId,
      origin: parsed.origin,
      reviewerProfileId: parsed.reviewerProfileId,
      ...(parsed.reviewerModel !== undefined ? { reviewerModel: parsed.reviewerModel } : {}),
      ...(parsed.requestedModel !== undefined ? { requestedModel: parsed.requestedModel } : {}),
      ...(parsed.resolvedModel !== undefined ? { resolvedModel: parsed.resolvedModel } : {}),
      ...(parsed.modelSelectionVerified !== undefined
        ? { modelSelectionVerified: parsed.modelSelectionVerified }
        : {}),
      ...(parsed.reviewerSessionId !== undefined ? { reviewerSessionId: parsed.reviewerSessionId } : {}),
      ...(parsed.reviewerTurnId !== undefined ? { reviewerTurnId: parsed.reviewerTurnId } : {}),
      ...(parsed.evidencePacketDigest ? { evidencePacketDigest: parsed.evidencePacketDigest } : {}),
      verdict: parsed.verdict,
      summary: parsed.summary,
      summaryDigest: parsed.summaryDigest,
      evidenceDigests: parsed.evidenceDigests,
      objectionIds: parsed.objections.map(o => o.objectionId),
      seq: e.seq,
    };
    state.adversarialReviews.set(rev.reviewId, rev);
    const reviewNodeId = `review:${rev.reviewId}`;
    upsertNode(state, e.seq, {
      id: reviewNodeId,
      kind: "review",
      label: `${rev.reviewerProfileId} (${rev.verdict})`,
      status: rev.verdict,
      digest: rev.summaryDigest,
      data: rev as unknown as Record<string, unknown>,
    });
    addEdge(state, e.seq, "verifies", reviewNodeId, `attempt:${rev.attempt}`);

    for (const o of parsed.objections) {
      const fullObj: ReviewObjection = {
        objectionId: o.objectionId,
        reviewId: rev.reviewId,
        targetAttempt: rev.attempt,
        bindingId: rev.bindingId,
        severity: o.severity,
        category: o.category,
        summary: o.summary,
        status: "open",
      };
      state.objections.set(fullObj.objectionId, fullObj);
      const objNodeId = `objection:${fullObj.objectionId}`;
      upsertNode(state, e.seq, {
        id: objNodeId,
        kind: "objection",
        label: `[${fullObj.severity}/${fullObj.category}] ${fullObj.summary.slice(0, 60)}`,
        status: "open",
        data: fullObj as unknown as Record<string, unknown>,
      });
      addEdge(state, e.seq, "raisesObjection", reviewNodeId, objNodeId);
      addEdge(state, e.seq, "contradicts", objNodeId, `attempt:${rev.attempt}`);
    }
  } else if (e.type === "ObjectionDecided") {
    const dec = objectionDecisionSchema.parse(d);
    const existing = state.objections.get(dec.objectionId);
    if (existing) {
      existing.status = dec.status;
      existing.dispositionReason = dec.reason;
      if (dec.resolvedByAttempt) existing.resolvedByAttempt = dec.resolvedByAttempt;
      existing.resolvedSeq = e.seq;
      const objNodeId = `objection:${existing.objectionId}`;
      upsertNode(state, e.seq, {
        id: objNodeId,
        kind: "objection",
        label: `[${existing.severity}/${existing.category}] ${existing.summary.slice(0, 60)}`,
        status: existing.status,
        data: existing as unknown as Record<string, unknown>,
      });
      if (dec.resolvedByAttempt && state.nodes.has(`attempt:${dec.resolvedByAttempt}`)) {
        addEdge(state, e.seq, "resolvedBy", objNodeId, `attempt:${dec.resolvedByAttempt}`);
      }
    }
  } else if (e.type === "GraphNodeUpserted") {
    upsertNode(state, e.seq, {
      id: String(d.id),
      kind: d.kind as GraphNodeKind,
      label: String(d.label),
      ...(typeof d.status === "string" ? { status: d.status } : {}),
      ...(typeof d.digest === "string" ? { digest: d.digest } : {}),
      data: (d.data && typeof d.data === "object" ? d.data : {}) as Record<string, unknown>,
    });
  } else if (e.type === "GraphEdgeAdded") {
    addEdge(
      state,
      e.seq,
      d.kind as GraphEdgeKind,
      String(d.from),
      String(d.to),
      d.data && typeof d.data === "object" ? (d.data as Record<string, unknown>) : undefined,
    );
  } else if (e.type === "Accepted" || e.type === "Rejected") {
    const attempt = String(d.attempt);
    const receipt = receiptFromEvent(state.projectId, e);
    const bId = receipt.bindingId;
    const binding = ensureBinding(state, bId);

    binding.decisions[attempt] = e.type;
    binding.reviews[attempt] = receipt;
    if (bId === defaultBindingId) {
      state.decisions.set(attempt, e.type);
      state.reviews.set(attempt, receipt);
    }

    if (e.type === "Accepted") {
      const prevAccepted = binding.accepted;
      binding.accepted = attempt;
      if (bId === defaultBindingId) state.accepted = attempt;
      const rev: BindingRevision = {
        seq: e.seq,
        eventId: receipt.eventId,
        requestId: receipt.requestId,
        candidate: attempt,
        target: binding.target,
        previousAccepted: prevAccepted,
        actor: receipt.actor,
      };
      binding.revisions.push(rev);

      const bindingNodeId = `binding:${bId}`;
      upsertNode(state, e.seq, {
        id: bindingNodeId,
        kind: "binding",
        label: binding.label,
        status: "published",
        digest: binding.target,
        data: { bindingId: bId, target: binding.target, accepted: attempt },
      });
      addEdge(state, e.seq, "binds", bindingNodeId, `attempt:${attempt}`, { seq: e.seq });
      if (prevAccepted && state.nodes.has(`attempt:${prevAccepted}`)) {
        addEdge(state, e.seq, "supersedes", `attempt:${attempt}`, `attempt:${prevAccepted}`);
      }
    }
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

export function buildGraphSnapshot(state: ProjectState): GraphSnapshot {
  return {
    projectId: state.projectId,
    sequence: state.events.length,
    target: state.target,
    bindings: [...state.bindings.values()].map(b => ({
      ...b,
      revisions: [...b.revisions],
      decisions: { ...b.decisions },
      reviews: { ...b.reviews },
    })),
    nodes: [...state.nodes.values()],
    edges: [...state.edges.values()],
  };
}

export function queryGraphNodes(
  state: ProjectState,
  filter: {
    kind?: GraphNodeKind;
    freshness?: "current" | "stale" | "unknown";
    status?: string;
    bindingId?: string;
  } = {},
): GraphNode[] {
  return [...state.nodes.values()].filter(n => {
    if (filter.kind && n.kind !== filter.kind) return false;
    if (filter.freshness && n.freshness !== filter.freshness) return false;
    if (filter.status && n.status !== filter.status) return false;
    if (filter.bindingId && n.data.bindingId !== filter.bindingId) return false;
    return true;
  });
}

export function buildLineageChain(state: ProjectState, startIdOrDigest: string): LineageChain {
  let attemptId: string | null = null;
  let bId: string | null = null;
  let startNodeId = startIdOrDigest;
  let hops = 0;

  if (startIdOrDigest.startsWith("binding:") || state.bindings.has(startIdOrDigest)) {
    const id = startIdOrDigest.startsWith("binding:") ? startIdOrDigest.slice("binding:".length) : startIdOrDigest;
    const binding = state.bindings.get(id);
    if (!binding) throw new ServiceError("INVALID_REQUEST", "Unknown binding: " + id);
    startNodeId = `binding:${id}`;
    bId = id;
    attemptId = binding.accepted;
    hops = attemptId ? 1 : 0;
  } else if (startIdOrDigest.startsWith("artifact:") || /^[a-f0-9]{64}$/.test(startIdOrDigest)) {
    const digest = startIdOrDigest.startsWith("artifact:") ? startIdOrDigest.slice("artifact:".length) : startIdOrDigest;
    startNodeId = `artifact:${digest}`;
    for (const [id, res] of state.results.entries()) {
      if (res.artifact === digest) {
        attemptId = id;
        bId = state.jobs.get(id)?.bindingId ?? defaultBindingId;
        hops = 1;
        break;
      }
    }
    if (!attemptId) throw new ServiceError("INVALID_REQUEST", "Unknown artifact digest: " + digest);
  } else {
    const id = startIdOrDigest.startsWith("attempt:") ? startIdOrDigest.slice("attempt:".length) : startIdOrDigest;
    if (!state.jobs.has(id)) throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown attempt or node: " + startIdOrDigest);
    startNodeId = `attempt:${id}`;
    attemptId = id;
    bId = state.jobs.get(id)?.bindingId ?? defaultBindingId;
    hops = 0;
  }

  const binding = bId ? state.bindings.get(bId) : undefined;
  const job = attemptId ? state.jobs.get(attemptId) : undefined;
  const result = attemptId ? state.results.get(attemptId) : undefined;
  const checks = attemptId ? combinedChecksForAttempt(state, attemptId) : [];
  const reviews = attemptId
    ? [...state.adversarialReviews.values()].filter(r => r.attempt === attemptId)
    : [];
  const objections = attemptId
    ? [...state.objections.values()].filter(o => o.targetAttempt === attemptId)
    : [];
  const receipt = attemptId && binding ? binding.reviews[attemptId] ?? null : null;
  const freshness: "current" | "stale" | "unknown" =
    !job || !binding?.target ? "unknown" : job.target === binding.target ? "current" : "stale";

  const relatedNodeIds = new Set<string>();
  if (state.nodes.has(startNodeId)) relatedNodeIds.add(startNodeId);
  if (bId && state.nodes.has(`binding:${bId}`)) relatedNodeIds.add(`binding:${bId}`);
  if (attemptId && state.nodes.has(`attempt:${attemptId}`)) relatedNodeIds.add(`attempt:${attemptId}`);
  if (result && state.nodes.has(`artifact:${result.artifact}`)) relatedNodeIds.add(`artifact:${result.artifact}`);
  for (const edge of state.edges.values()) {
    if (
      attemptId &&
      (edge.to === `attempt:${attemptId}` || edge.from === `attempt:${attemptId}`)
    ) {
      relatedNodeIds.add(edge.from);
      relatedNodeIds.add(edge.to);
    }
  }
  const nodes = [...relatedNodeIds].map(id => state.nodes.get(id)!).filter(Boolean);
  const edges = [...state.edges.values()].filter(
    ed => relatedNodeIds.has(ed.from) && relatedNodeIds.has(ed.to),
  );

  return {
    projectId: state.projectId,
    startNodeId,
    hops: Math.min(hops + (checks.length > 0 ? 1 : 0), 2),
    bindingId: bId,
    attemptId,
    artifactDigest: result?.artifact ?? null,
    inputRevision: job?.target ?? null,
    sourceDigest: job?.source ?? null,
    environmentDigest: job?.environment ?? null,
    published: Boolean(attemptId && binding?.accepted === attemptId),
    freshness,
    checks,
    reviews,
    objections,
    receipt,
    nodes,
    edges,
  };
}

function buildComparisonSide(state: ProjectState, attemptId: string): ComparisonAttemptSide {
  const job = state.jobs.get(attemptId);
  const result = state.results.get(attemptId);
  if (!job) throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown attempt: " + attemptId);
  const bId = job.bindingId;
  const binding = state.bindings.get(bId);
  const elig = evaluateCandidateEligibility(state, attemptId, bId);
  const checks = combinedChecksForAttempt(state, attemptId);
  return {
    attemptId,
    bindingId: bId,
    freshness: elig.freshness,
    review: binding?.decisions[attemptId] ?? (result ? "pending" : null),
    published: binding?.accepted === attemptId,
    eligibleForAcceptance: elig.eligible,
    blockingReasons: elig.reasons,
    ...(result ? { period: result.period, artifactDigest: result.artifact } : {}),
    inputRevision: job.target,
    sourceDigest: job.source,
    environmentDigest: job.environment,
    checks,
    openObjections: elig.openObjections,
  };
}

export function compareAttempts(
  state: ProjectState,
  leftAttemptId: string,
  rightAttemptId: string,
  leftInput?: Record<string, unknown>,
  rightInput?: Record<string, unknown>,
): ComparisonReport {
  const left = buildComparisonSide(state, leftAttemptId);
  const right = buildComparisonSide(state, rightAttemptId);
  const bId = right.bindingId;
  const binding = state.bindings.get(bId);

  const periodDelta =
    left.period !== undefined && right.period !== undefined ? right.period - left.period : null;
  const periodRatio =
    left.period !== undefined && right.period !== undefined && left.period !== 0
      ? right.period / left.period
      : null;

  const inputDiff: Array<{ key: string; left: unknown; right: unknown }> = [];
  if (leftInput || rightInput) {
    const keys = [...new Set([...Object.keys(leftInput ?? {}), ...Object.keys(rightInput ?? {})])].sort();
    for (const key of keys) {
      const lv = leftInput?.[key];
      const rv = rightInput?.[key];
      if (JSON.stringify(lv) !== JSON.stringify(rv)) {
        inputDiff.push({ key, left: lv, right: rv });
      }
    }
  }

  return {
    projectId: state.projectId,
    bindingId: bId,
    currentTarget: binding?.target ?? state.target,
    acceptedAttempt: binding?.accepted ?? state.accepted,
    left,
    right,
    periodDelta,
    periodRatio,
    inputDiff,
  };
}

export function listPendingInboxItems(state: ProjectState, projectRoot: string): InboxItem[] {
  const items: InboxItem[] = [];
  const approvalEventMap = new Map<string, { ts?: string; seq: number }>();
  const objectionEventMap = new Map<string, { ts?: string; seq: number }>();
  const resultEventMap = new Map<string, { ts?: string; seq: number }>();
  for (const ev of state.events) {
    const d = (ev.data ?? {}) as Record<string, any>;
    const rawTs = (ev as unknown as { ts?: unknown; at?: unknown }).ts ?? (ev as unknown as { at?: unknown }).at;
    const ts = typeof rawTs === "string" && rawTs ? rawTs : undefined;
    if (ev.type === "ApprovalRequested" && typeof d.approvalId === "string") {
      approvalEventMap.set(d.approvalId, { ts, seq: ev.seq });
    } else if (ev.type === "AdversarialReviewRecorded" && Array.isArray(d.objections)) {
      for (const obj of d.objections) {
        if (typeof obj?.objectionId === "string") {
          objectionEventMap.set(obj.objectionId, { ts, seq: ev.seq });
        }
      }
    } else if (ev.type === "AttemptTerminal" && typeof d.attempt === "string") {
      resultEventMap.set(d.attempt, { ts, seq: ev.seq });
    } else if (ev.type === "ResultCommitted" && typeof d.attempt === "string") {
      resultEventMap.set(d.attempt, { ts, seq: ev.seq });
    }
  }
  const eventBySeq = new Map(state.events.map(ev => [ev.seq, ev]));
  for (const [id] of state.results.entries()) {
    const node = state.nodes.get(`attempt:${id}`);
    const ev = node ? eventBySeq.get(node.updatedSeq) : undefined;
    if (ev) {
      const rawTs = (ev as unknown as { ts?: unknown; at?: unknown }).ts ?? (ev as unknown as { at?: unknown }).at;
      const ts = typeof rawTs === "string" && rawTs ? rawTs : undefined;
      resultEventMap.set(id, { ts, seq: ev.seq });
    }
  }

  for (const a of state.approvals.values()) {
    if (!a.decision) {
      const meta = approvalEventMap.get(a.approvalId);
      items.push({
        id: `${state.projectId}::approval:${a.approvalId}`,
        kind: "approval",
        projectId: state.projectId,
        projectRoot,
        priority: "critical",
        ...(meta?.ts ? { createdAt: meta.ts } : {}),
        ...(meta?.seq !== undefined ? { sourceEventSeq: meta.seq } : {}),
        consequenceKey: "inbox.consequenceApproval",
        consequenceParams: { tool: a.toolName, mode: a.permissionMode },
        targetTab: "evidence",
        targetObjectId: a.approvalId,
        summary: `${a.toolName}: ${a.summary}`,
        summaryKey: "inbox.approvalSummary",
        summaryParams: { tool: a.toolName, detail: a.summary },
        payload: {
          approvalId: a.approvalId,
          sessionId: a.sessionId,
          turnId: a.turnId,
          toolName: a.toolName,
          scopeSummary: a.summary,
          permissionMode: a.permissionMode,
        },
      });
    }
  }
  for (const obj of state.objections.values()) {
    if (obj.status === "open" && obj.severity === "blocking") {
      const meta = objectionEventMap.get(obj.objectionId);
      items.push({
        id: `${state.projectId}::objection:${obj.objectionId}`,
        kind: "objection",
        projectId: state.projectId,
        projectRoot,
        priority: "high",
        ...(meta?.ts ? { createdAt: meta.ts } : {}),
        ...(meta?.seq !== undefined ? { sourceEventSeq: meta.seq } : {}),
        consequenceKey: "inbox.consequenceObjection",
        consequenceParams: { candidate: obj.targetAttempt },
        targetTab: "graph",
        targetAttemptId: obj.targetAttempt,
        targetObjectId: obj.objectionId,
        summary: `Blocking objection (${obj.category}) on ${obj.targetAttempt}: ${obj.summary}`,
        summaryKey: "inbox.objectionSummary",
        summaryParams: { category: obj.category, candidate: obj.targetAttempt, detail: obj.summary },
        payload: {
          objectionId: obj.objectionId,
          reviewId: obj.reviewId,
          candidate: obj.targetAttempt,
          bindingId: obj.bindingId,
          category: obj.category,
          severity: obj.severity,
        },
      });
    }
  }
  for (const [id, result] of state.results.entries()) {
    const job = state.jobs.get(id);
    const bId = job?.bindingId ?? defaultBindingId;
    const binding = state.bindings.get(bId);
    const decided = binding ? Boolean(binding.decisions[id]) : state.decisions.has(id);
    if (!decided) {
      const elig = evaluateCandidateEligibility(state, id, bId);
      const meta = state.resultMeta.get(id) ?? resultEventMap.get(id);
      items.push({
        id: `${state.projectId}::review:${id}`,
        kind: "review",
        projectId: state.projectId,
        projectRoot,
        priority: "normal",
        ...(meta?.ts ? { createdAt: meta.ts } : {}),
        ...(meta?.seq !== undefined ? { sourceEventSeq: meta.seq } : {}),
        consequenceKey: elig.eligible ? "inbox.consequenceReviewEligible" : "inbox.consequenceReviewBlocked",
        consequenceParams: { candidate: id, bindingId: bId },
        targetTab: "evidence",
        targetAttemptId: id,
        targetObjectId: id,
        summary: `Candidate ${id} (${elig.freshness}) awaiting review on ${bId}`,
        summaryKey: "inbox.reviewSummary",
        summaryParams: { candidate: id, freshness: elig.freshness, bindingId: bId },
        payload: {
          candidate: id,
          bindingId: bId,
          freshness: elig.freshness,
          period: result.period,
          checksPassed: elig.failedChecks.length === 0,
          blockingObjections: elig.openObjections.length,
          eligible: elig.eligible,
          blockingReasons: elig.reasons,
        },
      });
    }
  }
  const rank: Record<string, number> = { critical: 0, high: 1, normal: 2 };
  items.sort((a, b) => {
    const r = (rank[a.priority ?? "normal"] ?? 2) - (rank[b.priority ?? "normal"] ?? 2);
    if (r !== 0) return r;
    const sa = a.sourceEventSeq ?? Number.MAX_SAFE_INTEGER;
    const sb = b.sourceEventSeq ?? Number.MAX_SAFE_INTEGER;
    return sa - sb;
  });
  return items;
}

export function buildProjectSummary(state: ProjectState) {
  return {
    projectId: state.projectId,
    bindingId: defaultBindingId,
    sequence: state.events.length,
    target: state.target,
    accepted: state.accepted,
    attempts: [...state.jobs].map(([id, j]) => {
      const r = state.results.get(id);
      const t = state.terminals.get(id);
      const binding = state.bindings.get(j.bindingId);
      const target = binding?.target ?? state.target;
      const accepted = binding?.accepted ?? state.accepted;
      const decision = binding?.decisions[id] ?? state.decisions.get(id);
      const receipt = binding?.reviews[id] ?? state.reviews.get(id) ?? null;
      const execution = r ? "complete" : t?.outcome ?? "incomplete";
      const extraVerifications = state.verifications.get(id);
      return {
        id,
        execution,
        freshness: j.target === target ? "current" : "stale",
        review: decision ?? (r ? "pending" : null),
        receipt,
        published: accepted === id,
        period: r?.period,
        artifact: r?.artifact,
        checks: r?.checks,
        ...(extraVerifications?.length ? { verifications: extraVerifications } : {}),
        ...(t ? { terminal: t } : {}),
        ...(j.snapshot ? { snapshot: j.snapshot } : {}),
        ...(j.sandbox ? { sandbox: j.sandbox } : {}),
      };
    }),
  };
}
