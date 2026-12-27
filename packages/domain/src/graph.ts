import { impactTree, type ImpactStep } from "./impact.ts";
import {
  bindingId as defaultBindingId,
  normalizeResultManifest,
  ServiceError,
  type GraphNode,
  type GraphSnapshot,
  type LineageChain,
} from "../../contracts/src/index.ts";
import { combinedChecksForAttempt } from "./review.ts";
import type { ProjectState } from "./state.ts";

/**
 * Directional, cycle-safe typed stale propagation across the epistemic research graph.
 *
 * Edge semantics:
 * - `derivedFrom` (v -> u), `dependsOn` (v -> u), `consumed` (v -> u): v becomes stale when u changes/becomes stale.
 * - `produced` (u -> v), `producedBy` (v -> u): artifact v becomes stale when producer u becomes stale.
 * - `supports` (u -> claim): recalculate all supporting nodes for `claim`; `claim` becomes stale ONLY if zero
 *   non-stale, non-dead_end supporting nodes remain.
 * - `cites` (v -> u), `reviews` (v -> u), `verifies` (review v -> u), `binds_manuscript` (v -> u): v becomes stale.
 * - `supersedes` (new -> old): preserves history without propagating stale to independent branches.
 * - `dead_end` nodes: permanent negative results — never deleted and never converted to current/published.
 */
export function propagateStaleFrom(
  state: ProjectState,
  rootNodeId: string,
  seq: number,
  reason: string,
  impact: ImpactStep[] = impactTree(state.nodes, state.edges.values(), rootNodeId),
): string[] {
  const marked: string[] = [];
  for (const { id, parent, edge } of impact) {
    const node = state.nodes.get(id)!;
    node.freshness = "stale";
    node.updatedSeq = seq;
    const path = parent === rootNodeId ? [] : state.staleReasons.get(parent)!.edgePath;
    const { from, to, kind } = edge;
    state.staleReasons.set(id, {
      nodeId: id,
      reason,
      rootCauseNodeId: rootNodeId,
      rootCauseSeq: seq,
      edgePath: [...path, { from, to, kind }],
      markedAtSeq: seq,
    });
    marked.push(id);
  }
  return marked;
}

export function buildGraphSnapshot(state: ProjectState): GraphSnapshot {
  return {
    projectId: state.projectId,
    sequence: state.events.length,
    target: state.target,
    bindings: [...state.bindings.values()].map(b => ({
      ...b,
      revisions: [...b.revisions],
      decisionHistory: [...b.decisionHistory],
      decisions: { ...b.decisions },
      reviews: { ...b.reviews },
    })),
    nodes: [...state.nodes.values()],
    edges: [...state.edges.values()],
  };
}

/** An empty filter means any. A value that no node has is allowed: it finds nothing. */
export type GraphFilter = {
  kind?: string | null;
  freshness?: string | null;
  status?: string | null;
  bindingId?: string | null;
};

export function queryGraphNodes(state: ProjectState, filter: GraphFilter = {}): GraphNode[] {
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
    const digest = startIdOrDigest.startsWith("artifact:")
      ? startIdOrDigest.slice("artifact:".length)
      : startIdOrDigest;
    const selected = state.nodes.get(startIdOrDigest);
    for (const [id, res] of state.results.entries()) {
      const norm = normalizeResultManifest(res, state.jobs.get(id)?.bindingId ?? defaultBindingId);
      const matched = norm.primaryArtifactDigest === digest || norm.artifacts.some(a => a.digest === digest);
      if (selected?.kind === "artifact" ? selected.data.attemptId === id : matched) {
        if (attemptId) throw new ServiceError("INVALID_REQUEST", "Ambiguous digest. Select an artifact node");
        attemptId = id;
        bId = state.jobs.get(id)?.bindingId ?? defaultBindingId;
        hops = 1;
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
  const reviews = attemptId ? [...state.adversarialReviews.values()].filter(r => r.attempt === attemptId) : [];
  const objections = attemptId ? [...state.objections.values()].filter(o => o.targetAttempt === attemptId) : [];
  const receipt = attemptId && binding ? (binding.reviews[attemptId] ?? null) : null;
  const freshness: "current" | "stale" | "unknown" =
    !job || !binding?.target ? "unknown" : job.target === binding.target ? "current" : "stale";

  const normResult = result ? normalizeResultManifest(result, bId ?? defaultBindingId) : null;
  const relatedNodeIds = new Set<string>();
  if (state.nodes.has(startNodeId)) relatedNodeIds.add(startNodeId);
  if (bId && state.nodes.has(`binding:${bId}`)) relatedNodeIds.add(`binding:${bId}`);
  if (attemptId && state.nodes.has(`attempt:${attemptId}`)) relatedNodeIds.add(`attempt:${attemptId}`);
  for (const edge of state.edges.values()) {
    if (attemptId && (edge.to === `attempt:${attemptId}` || edge.from === `attempt:${attemptId}`)) {
      relatedNodeIds.add(edge.from);
      relatedNodeIds.add(edge.to);
    }
  }
  const nodes = [...relatedNodeIds].map(id => state.nodes.get(id)!).filter(Boolean);
  const edges = [...state.edges.values()].filter(ed => relatedNodeIds.has(ed.from) && relatedNodeIds.has(ed.to));

  return {
    projectId: state.projectId,
    startNodeId,
    hops: Math.min(hops + (checks.length > 0 ? 1 : 0), 2),
    bindingId: bId,
    attemptId,
    artifactDigest: normResult?.primaryArtifactDigest ?? null,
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
