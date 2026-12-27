import {
  bindingId as defaultBindingId,
  normalizeResultManifest,
  type InboxItem,
  type ProjectSummary,
} from "../../contracts/src/index.ts";
import { evaluateCandidateEligibility } from "./review.ts";
import type { ProjectState } from "./state.ts";

export * from "./apply-event.ts";
export * from "./comparison.ts";
export * from "./graph.ts";
export * from "./permissions.ts";
export * from "./review.ts";
export * from "./state.ts";
export * from "./validate-event.ts";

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
