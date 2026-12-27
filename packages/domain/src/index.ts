import {
  comparisonBlocker,
  publicationEvents,
  requestedPermissionsOf,
  approvalNarrowingOf,
  automaticApprovalOf,
  requestedEnvironmentOf,
  toolKindOf,
} from "../../contracts/src/browser.ts";
import {
  adversarialReviewSchema,
  bindingId as defaultBindingId,
  epistemicNodeRecordSchema,
  normalizeResultManifest,
  objectionDecisionSchema,
  reproducibilityVerificationSchema,
  ServiceError,
  validatePermissionMode,
  verificationCheckSchema,
  type AdversarialReview,
  type ApprovalDecision,
  type AttemptOutcome,
  type AttemptTerminalRecord,
  type BindingRevision,
  type BindingState,
  type ComparisonAttemptSide,
  type ComparisonReport,
  type EventRecord,
  type FrozenFileEntry,
  type FrozenSnapshot,
  type GraphEdgeKind,
  type GraphNode,
  type GraphNodeKind,
  type HarnessCapabilities,
  type HarnessTransportKind,
  type InboxItem,
  type PlanApprovalScope,
  type ProjectSummary,
  type ProposedPlan,
  type ResultManifest,
  type ReviewObjection,
  type SandboxGrant,
  type SandboxReport,
  type TokenUsage,
  type TurnOutcome,
} from "../../contracts/src/index.ts";
import { propagateStaleFrom } from "./graph.ts";
import { receiptFromEvent, combinedChecksForAttempt, evaluateCandidateEligibility } from "./review.ts";
import type { JobRecord, ProjectState } from "./state.ts";

export * from "./graph.ts";
export * from "./permissions.ts";
export * from "./review.ts";
export * from "./state.ts";
export * from "./validate-event.ts";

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

function upsertNode(state: ProjectState, seq: number, node: Omit<GraphNode, "createdSeq" | "updatedSeq">) {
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
    staleReasons: new Map(),
    reproducibilityVerifications: new Map(),
    plans: new Map(),
  };
  upsertNode(state, 0, {
    id: `project:${projectId}`,
    kind: "project",
    label: projectId,
    data: { projectId },
  });
  return state;
}

function refreshBindingGraphFreshness(state: ProjectState, bId: string, seq: number) {
  const binding = state.bindings.get(bId);
  if (!binding) return;
  for (const [attemptId, job] of state.jobs.entries()) {
    if (job.bindingId !== bId) continue;
    const nodeId = `attempt:${attemptId}`;
    const node = state.nodes.get(nodeId);
    if (node) {
      const nextFreshness = job.target === binding.target ? "current" : "stale";
      const becameStale = nextFreshness === "stale" && node.freshness !== "stale";
      node.freshness = nextFreshness;
      node.updatedSeq = seq;
      if (becameStale) {
        state.staleReasons.set(nodeId, {
          nodeId,
          reason: `Binding ${bId} target updated to ${binding.target.slice(0, 12)}`,
          rootCauseNodeId: `binding:${bId}`,
          rootCauseSeq: seq,
          edgePath: [{ from: nodeId, to: `binding:${bId}`, kind: "targets" }],
          markedAtSeq: seq,
        });
        propagateStaleFrom(
          state,
          nodeId,
          seq,
          `Upstream attempt ${attemptId} became stale after binding ${bId} target changed`,
        );
      } else if (nextFreshness === "current") {
        state.staleReasons.delete(nodeId);
      }
    }
  }
}

export function applyDomainEvent(state: ProjectState, e: EventRecord, resolvedManifest?: ResultManifest): void {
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
    const bId = resolvedManifest.bindingId;
    const binding = ensureBinding(state, bId);
    if (resolvedManifest.metadata?.datasetNode)
      addEdge(state, e.seq, "dependsOn", "attempt:" + attemptId, String(resolvedManifest.metadata.datasetNode));
    const norm = normalizeResultManifest(resolvedManifest, bId);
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
        manifestSchema: norm.schema,
        target: resolvedManifest.attempt.inputRevision,
        source: resolvedManifest.attempt.source,
        environment: resolvedManifest.attempt.environment,

        primaryValue: norm.primaryValue,
        primaryUnit: norm.primaryUnit,
        primaryLabel: norm.primaryLabel,
        artifactDigest: norm.primaryArtifactDigest,
        ...(norm.reproducibility ? { reproducibility: norm.reproducibility } : {}),
      },
    });
    {
      for (const art of resolvedManifest.artifacts) {
        const artifactNodeId = `artifact:${encodeURIComponent(attemptId)}:${encodeURIComponent(art.artifactId)}`;
        upsertNode(state, e.seq, {
          id: artifactNodeId,
          kind: "artifact",
          label: art.label || `${attemptId} ${art.artifactId}`,
          freshness,
          ...(art.digest ? { digest: art.digest } : {}),
          data: {
            artifactId: art.artifactId,
            kind: art.kind,
            role: art.role,
            digest: art.digest,
            attemptId,
            bindingId: art.bindingId ?? bId,
            value: art.kind === "quantity" ? art.value : null,
            unit: art.kind === "quantity" ? art.unit : null,
          },
        });
        addEdge(state, e.seq, "producedBy", artifactNodeId, `attempt:${attemptId}`);
        addEdge(state, e.seq, "produced", `attempt:${attemptId}`, artifactNodeId);
      }
    }

    for (let i = 0; i < norm.checks.length; i++) {
      const c = norm.checks[i];
      const checkNodeId = c.checkId ? `check:${c.checkId}` : `check:${attemptId}:manifest-${i}`;
      upsertNode(state, e.seq, {
        id: checkNodeId,
        kind: "check",
        label: c.name,
        status: c.passed ? "passed" : "failed",
        data: { attemptId, bindingId: bId, engine: c.engine || "manifest", ...c },
      });
      addEdge(state, e.seq, "verifies", checkNodeId, `attempt:${attemptId}`);
    }
  } else if (
    [...publicationEvents, "DatasetRegistered", "DatasetRevisionAdded", "EpistemicNodeRecorded"].includes(e.type)
  ) {
    const parsed = epistemicNodeRecordSchema.parse(d);
    const prev = state.nodes.get(parsed.nodeId);
    const digestChanged = Boolean(prev?.digest && parsed.digest && prev.digest !== parsed.digest);
    const markedStaleExplicitly = parsed.freshness === "stale" && prev?.freshness !== "stale";
    upsertNode(state, e.seq, {
      id: parsed.nodeId,
      kind: parsed.kind,
      label: parsed.label,
      ...(parsed.status ? { status: parsed.status } : parsed.kind === "dead_end" ? { status: "dead_end" } : {}),
      freshness: parsed.freshness ?? (parsed.kind === "dead_end" ? "unknown" : (prev?.freshness ?? "current")),
      ...(parsed.digest ? { digest: parsed.digest } : {}),
      data: parsed.data,
    });
    for (const edge of parsed.edges) {
      if (edge.direction === "incoming") {
        addEdge(state, e.seq, edge.kind, edge.targetId, parsed.nodeId, edge.data);
      } else {
        addEdge(state, e.seq, edge.kind, parsed.nodeId, edge.targetId, edge.data);
      }
    }
    for (const edge of parsed.edges) {
      if (
        edge.kind === "supersedes" &&
        (parsed.nodeId.startsWith("paper:") ||
          parsed.nodeId.startsWith("ep:") ||
          parsed.nodeId.startsWith("manuscript:"))
      ) {
        const old = state.nodes.get(edge.targetId);
        if (old && old.kind !== "dead_end") {
          old.freshness = "stale";
          old.updatedSeq = e.seq;
          state.staleReasons.set(old.id, {
            nodeId: old.id,
            reason: "Superseded by " + parsed.nodeId,
            rootCauseNodeId: parsed.nodeId,
            rootCauseSeq: e.seq,
            markedAtSeq: e.seq,
            edgePath: [{ from: parsed.nodeId, to: old.id, kind: "supersedes" }],
          });
          propagateStaleFrom(state, old.id, e.seq, "Revised " + old.id);
        }
      }
    }
    // A proposal or a refusal still quotes the prior evidence until accepted.
    // Replay must also handle dependencies that were already stale at insertion.
    const inserted = state.nodes.get(parsed.nodeId)!;
    if (parsed.kind !== "dead_end" && !(parsed.kind === "manuscript_fragment" && parsed.data.historical === true)) {
      const dependency = parsed.edges.find(
        edge =>
          edge.direction !== "incoming" &&
          ["derivedFrom", "dependsOn", "cites", "binds_manuscript"].includes(edge.kind) &&
          (state.nodes.get(edge.targetId)?.freshness === "stale" ||
            (edge.kind === "binds_manuscript" &&
              parsed.data.attemptId !== undefined &&
              state.bindings.get(String(parsed.data.bindingId))?.accepted !== parsed.data.attemptId)),
      );
      if (dependency) {
        const reason = "Outdated dependency " + dependency.targetId;
        inserted.freshness = "stale";
        state.staleReasons.set(parsed.nodeId, {
          nodeId: parsed.nodeId,
          reason,
          rootCauseNodeId: dependency.targetId,
          rootCauseSeq: e.seq,
          markedAtSeq: e.seq,
          edgePath: [{ from: parsed.nodeId, to: dependency.targetId, kind: dependency.kind }],
        });
        propagateStaleFrom(state, parsed.nodeId, e.seq, reason);
      }
    }
    if (digestChanged || markedStaleExplicitly) {
      propagateStaleFrom(
        state,
        parsed.nodeId,
        e.seq,
        digestChanged ? `Upstream node ${parsed.nodeId} digest changed` : `Upstream node ${parsed.nodeId} marked stale`,
      );
    }
  } else if (e.type === "ReproducibilityVerified") {
    const parsed = reproducibilityVerificationSchema.parse(d);
    const list = state.reproducibilityVerifications.get(parsed.attemptId) ?? [];
    list.push(parsed);
    state.reproducibilityVerifications.set(parsed.attemptId, list);
    const checkNodeId = `check:repro:${parsed.verificationId}`;
    upsertNode(state, e.seq, {
      id: checkNodeId,
      kind: "check",
      label: `Reproducibility (${parsed.criterion})`,
      status: parsed.passed ? "passed" : "failed",
      ...(parsed.observedDigest ? { digest: parsed.observedDigest } : {}),
      data: parsed as unknown as Record<string, unknown>,
    });
    addEdge(state, e.seq, "verifies", checkNodeId, `attempt:${parsed.attemptId}`);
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
      ...(parsed.modelSelectionVerified !== undefined ? { modelSelectionVerified: parsed.modelSelectionVerified } : {}),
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
  } else if (e.type === "SessionPermissionLowered") {
    const session = state.sessions.get(String(d.sessionId));
    if (session) session.permissionMode = validatePermissionMode(d.mode);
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
    const toolKind = toolKindOf(d.toolKind);
    const permissions = requestedPermissionsOf(d.permissions);
    const environment = requestedEnvironmentOf(d.environment);
    state.approvals.set(approvalId, {
      approvalId,
      sessionId: String(d.sessionId),
      turnId: String(d.turnId),
      toolName: String(d.toolName ?? "tool"),
      ...(toolKind ? { toolKind } : {}),
      summary: String(d.summary ?? ""),
      ...(permissions ? { permissions } : {}),
      ...(environment !== undefined ? { environment } : {}),
      permissionMode: validatePermissionMode(d.permissionMode),
      ...(typeof d.threadId === "string" && d.threadId ? { threadId: d.threadId } : {}),
      ...(e.ts ? { requestedAt: e.ts } : {}),
    });
  } else if (e.type === "ApprovalResolved") {
    const existing = state.approvals.get(String(d.approvalId));
    if (existing) {
      existing.decision = d.decision as ApprovalDecision;
      const automatic = automaticApprovalOf(d.automatic);
      if (automatic) existing.automatic = automatic;
      const narrowedBy = approvalNarrowingOf(d.narrowedBy);
      if (narrowedBy) existing.narrowedBy = narrowedBy;
      if (typeof d.reason === "string") existing.reason = d.reason;
      if (e.actor) existing.decidedBy = e.actor;
      if (e.ts) existing.decidedAt = e.ts;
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
  } else if (e.type === "PlanProposed") {
    const raw = d.plan as ProposedPlan;
    const plan: ProposedPlan = {
      ...raw,
      projectId: raw.projectId ?? state.projectId,
      revision: typeof raw.revision === "number" && raw.revision >= 1 ? raw.revision : 1,
      status: "pending",
      approvalScope: undefined,
      decidedAt: undefined,
      decidedBy: undefined,
      steps: Array.isArray(raw.steps) ? raw.steps.map(s => ({ ...s })) : [],
      ...(Array.isArray(raw.revisions)
        ? {
            revisions: raw.revisions.map(r => ({
              ...r,
              steps: Array.isArray(r.steps) ? r.steps.map(s => ({ ...s })) : [],
            })),
          }
        : {}),
    };
    state.plans.set(plan.planId, plan);
  } else if (e.type === "PlanDecided") {
    const existing = state.plans.get(String(d.planId));
    if (existing) {
      const decision = d.decision as ProposedPlan["status"];
      existing.status = decision;
      if (typeof d.decidedAt === "string") existing.decidedAt = d.decidedAt;
      if (typeof d.decidedBy === "string") existing.decidedBy = d.decidedBy;
      if (typeof d.reason === "string") existing.reason = d.reason;
      if (typeof d.executionPromptDigest === "string") existing.executionPromptDigest = d.executionPromptDigest;
      if (decision === "approved" && d.approvalScope && typeof d.approvalScope === "object") {
        existing.approvalScope = d.approvalScope as PlanApprovalScope;
        if (!existing.decidedBy && existing.approvalScope.approvedBy) {
          existing.decidedBy = existing.approvalScope.approvedBy;
        }
      } else if (decision === "rejected" || decision === "aborted") {
        existing.approvalScope = undefined;
      }
    }
  }
  state.events.push(e);
  state.requests.set(e.requestId, e);
}

function buildComparisonSide(state: ProjectState, attemptId: string): ComparisonAttemptSide {
  const job = state.jobs.get(attemptId);
  const result = state.results.get(attemptId);
  if (!job) throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown attempt: " + attemptId);
  const bId = job.bindingId;
  const binding = state.bindings.get(bId);
  const elig = evaluateCandidateEligibility(state, attemptId, bId);
  const checks = combinedChecksForAttempt(state, attemptId);
  const norm = result ? normalizeResultManifest(result, bId) : null;
  return {
    attemptId,
    bindingId: bId,
    freshness: elig.freshness,
    review: binding?.decisions[attemptId] ?? (result ? "pending" : null),
    published: binding?.accepted === attemptId,
    eligibleForAcceptance: elig.eligible,
    blockingReasons: elig.reasons,
    ...(norm
      ? {
          primaryValue: norm.primaryValue,
          primaryUnit: norm.primaryUnit,
          primaryLabel: norm.primaryLabel,
          manifestSchema: norm.schema,
          artifactDigest: norm.primaryArtifactDigest,
        }
      : {}),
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

  const a = state.results.get(leftAttemptId),
    b = state.results.get(rightAttemptId);
  const scalarDiffs: NonNullable<ComparisonReport["scalarDiffs"]> = [];
  const quantities = (m: typeof a) => m?.artifacts.filter(q => q.kind === "quantity") ?? [];
  const key = (m: typeof a, q: ReturnType<typeof quantities>[number]) =>
    q.semanticId
      ? "s:" + q.semanticId
      : JSON.stringify([q.bindingId ?? m!.bindingId, q.artifactId === m!.primaryArtifactId ? null : q.artifactId]);
  const la = quantities(a),
    rb = quantities(b);
  const blocked = comparisonBlocker([left, right]);
  for (const k of new Set([...la.map(q => key(a, q)), ...rb.map(q => key(b, q))])) {
    const ls = la.filter(q => key(a, q) === k),
      rs = rb.filter(q => key(b, q) === k);
    const l = ls[0],
      r = rs[0];
    const reason =
      ls.length > 1 || rs.length > 1
        ? "ambiguous"
        : !l || !r
          ? "unmatched"
          : blocked
            ? blocked
            : l.value == null || r.value == null
              ? "missing_value"
              : undefined;
    const simple =
      !reason &&
      l.unit === r.unit &&
      !l.temperatureSemantics &&
      !r.temperatureSemantics &&
      ["m", "kg", "s", "1", "Pa"].includes(l.unit);
    scalarDiffs.push({
      artifactId: (l ?? r).artifactId,
      label: (l ?? r).label,
      leftId: l?.artifactId,
      rightId: r?.artifactId,
      primary: !!l && !!r && l.artifactId === a!.primaryArtifactId && r.artifactId === b!.primaryArtifactId,
      leftValue: l?.value ?? null,
      rightValue: r?.value ?? null,
      leftUnit: l?.unit ?? null,
      rightUnit: r?.unit ?? null,
      leftTemperature: l?.temperatureSemantics,
      rightTemperature: r?.temperatureSemantics,
      delta: simple ? r.value! - l.value! : null,
      ratio: simple && l.value !== 0 ? r.value! / l.value! : null,
      unitsCompatible: simple,
      reason: reason ?? (simple ? undefined : "conversion_required"),
    });
  }
  const primaryComparison = scalarDiffs.find(s => s.primary);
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
    primaryComparison,
    primaryDelta: primaryComparison?.delta ?? null,
    primaryRatio: primaryComparison?.ratio ?? null,
    primaryUnit: primaryComparison?.deltaUnit ?? primaryComparison?.leftUnit ?? null,
    unitsCompatible: primaryComparison?.unitsCompatible ?? false,
    ...(scalarDiffs.length > 0 ? { scalarDiffs } : {}),
    inputDiff,
  };
}

export function listPendingInboxItems(state: ProjectState, projectRoot: string): InboxItem[] {
  const items: InboxItem[] = [];
  const approvalEventMap = new Map<string, { ts?: string; seq: number }>();
  const objectionEventMap = new Map<string, { ts?: string; seq: number }>();
  const resultEventMap = new Map<string, { ts?: string; seq: number }>();
  for (const ev of state.events) {
    const d = (ev.data ?? {}) as Record<string, unknown>;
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
        ...(a.threadId ? { targetThreadId: a.threadId } : {}),
        summary: `${a.toolName}: ${a.summary}`,
        summaryKey: "inbox.approvalSummary",
        summaryParams: { tool: a.toolName, detail: a.summary },
        payload: {
          approvalId: a.approvalId,
          sessionId: a.sessionId,
          turnId: a.turnId,
          toolName: a.toolName,
          ...(a.toolKind ? { toolKind: a.toolKind } : {}),
          scopeSummary: a.summary,
          ...(a.permissions ? { permissions: a.permissions } : {}),
          ...(a.environment !== undefined ? { environment: a.environment } : {}),
          permissionMode: a.permissionMode,
          ...(a.threadId ? { threadId: a.threadId } : {}),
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
      const norm = normalizeResultManifest(result, bId);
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

          primaryValue: norm.primaryValue,
          primaryUnit: norm.primaryUnit,
          checksPassed: elig.failedChecks.length === 0,
          blockingObjections: elig.openObjections.length,
          eligible: elig.eligible,
          blockingReasons: elig.reasons,
        },
      });
    }
  }
  for (const plan of state.plans.values()) {
    if (plan.status === "pending") {
      items.push({
        id: `${state.projectId}::plan:${plan.planId}`,
        kind: "plan",
        projectId: state.projectId,
        projectRoot,
        priority: "high",
        ...(plan.createdAt ? { createdAt: plan.createdAt } : {}),
        consequenceKey: "inbox.consequencePlan",
        consequenceParams: { title: plan.title },
        ...(plan.threadId ? { targetThreadId: plan.threadId } : {}),
        targetObjectId: plan.planId,
        summary: `Plan awaiting approval: ${plan.title}`,
        summaryKey: "inbox.planSummary",
        summaryParams: { title: plan.title, rev: plan.revision ?? 1 },
        payload: {
          planId: plan.planId,
          sessionId: plan.sessionId,
          turnId: plan.turnId,
          ...(plan.threadId ? { threadId: plan.threadId } : {}),
          ...(plan.taskId ? { taskId: plan.taskId } : {}),
          revision: plan.revision ?? 1,
          ...(plan.planDigest ? { planDigest: plan.planDigest } : {}),
          title: plan.title,
          stepsCount: plan.steps.length,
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

export function buildProjectSummary(state: ProjectState): ProjectSummary {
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
      const execution = r ? "complete" : (t?.outcome ?? "incomplete");
      const extraVerifications = state.verifications.get(id);
      const norm = r ? normalizeResultManifest(r, j.bindingId) : null;
      const staleExplanation = state.staleReasons.get(`attempt:${id}`);
      const reproVerifs = state.reproducibilityVerifications.get(id);
      return {
        id,
        bindingId: j.bindingId,
        bindingTarget: target,
        bindingAccepted: binding?.accepted ?? null,
        execution,
        freshness: j.target === target && !staleExplanation ? "current" : "stale",
        review: decision ?? (r ? "pending" : null),
        receipt,
        published: accepted === id,

        artifactDigest: norm?.primaryArtifactDigest,
        ...(norm
          ? {
              manifestSchema: norm.schema,
              primaryValue: norm.primaryValue,
              primaryUnit: norm.primaryUnit,
              primaryLabel: norm.primaryLabel,
              ...(norm.reproducibility ? { reproducibility: norm.reproducibility } : {}),
            }
          : {}),
        checks: r?.checks,
        ...(extraVerifications?.length ? { verifications: extraVerifications } : {}),
        ...(staleExplanation ? { staleExplanation } : {}),
        ...(reproVerifs?.length ? { reproducibilityVerifications: reproVerifs } : {}),
        ...(t ? { terminal: t } : {}),
        ...(j.snapshot ? { snapshot: j.snapshot } : {}),
        ...(j.sandbox ? { sandbox: j.sandbox } : {}),
      };
    }),
  };
}
