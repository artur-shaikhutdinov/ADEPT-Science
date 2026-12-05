import {
  bindingId,
  ServiceError,
  type AttemptOutcome,
  type Decision,
  type EventRecord,
  type FrozenFileEntry,
  type FrozenSnapshot,
  type LogChunkRef,
  type Receipt,
  type ResultManifest,
  type SandboxGrant,
  type SandboxReport,
} from "../../contracts/src/index.ts";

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
  }
  state.events.push(e);
  state.requests.set(e.requestId, e);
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
