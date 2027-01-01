import { z } from "zod";
import { sha256Schema } from "./primitives.ts";
import type { DecisionHistoryEntry, DecisionStatus, Receipt, ReviewObjection, AdversarialReview } from "./review.ts";

// --- V-04 canonical research graph, verification checks, adversarial reviews, and bindings ---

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
  | "publication"
  | "citation"
  | "dead_end"
  | "manuscript_fragment";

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
  "citation",
  "dead_end",
  "manuscript_fragment",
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
  | "resolvedBy"
  | "consumed"
  | "produced"
  | "dependsOn"
  | "cites"
  | "reviews"
  | "branchedFrom"
  | "historicalReference"
  | "binds_manuscript"
  | "refines"
  | "exception"
  | "withdraws";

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
  "consumed",
  "produced",
  "dependsOn",
  "cites",
  "reviews",
  "branchedFrom",
  "historicalReference",
  "binds_manuscript",
  "refines",
  "exception",
  "withdraws",
];

export type StaleExplanation = {
  nodeId: string;
  reason: string;
  rootCauseNodeId: string;
  rootCauseSeq: number;
  edgePath: Array<{ from: string; to: string; kind: GraphEdgeKind }>;
  markedAtSeq: number;
};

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
  scope?: ParameterRange;
  withdrawnAt?: number;
  compatibleWith?: string[];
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
  /** The published candidates. A withdrawal adds nothing here and removes nothing: see `decisionHistory`. */
  revisions: BindingRevision[];
  /** Every decision and every withdrawal, oldest first (#110). */
  decisionHistory: DecisionHistoryEntry[];
  decisions: Record<string, DecisionStatus>;
  /** The receipts of the decisions in force. That of a withdrawn one is no longer here. */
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

export const epistemicNodeRecordSchema = z.object({
  nodeId: z.string().trim().min(1).max(256),
  kind: z.enum([
    "question",
    "hypothesis",
    "claim",
    "evidence",
    "dataset",
    "experiment",
    "derivation",
    "citation",
    "dead_end",
    "manuscript_fragment",
    "publication",
  ]),
  label: z.string().trim().min(1).max(512),
  status: z.string().max(128).optional(),
  freshness: z.enum(["current", "stale", "unknown"]).optional(),
  digest: sha256Schema.optional(),
  data: z.record(z.string(), z.unknown()).default({}),
  edges: z
    .array(
      z.object({
        kind: z.enum([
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
          "consumed",
          "produced",
          "dependsOn",
          "cites",
          "reviews",
          "branchedFrom",
          "historicalReference",
          "binds_manuscript",
        ]),
        targetId: z.string().trim().min(1).max(256),
        direction: z.enum(["outgoing", "incoming"]).default("outgoing"),
        data: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .default([]),
});

export type EpistemicNodeRecord = z.infer<typeof epistemicNodeRecordSchema>;

// Half-open intervals in the canonical unit of a project parameter.
export const parameterRange = z
  .strictObject({
    parameter: z.string().trim().min(1).max(128),
    lower: z.number().finite(),
    upper: z.number().finite(),
  })
  .refine(r => r.lower < r.upper, "Empty parameter range");
export type ParameterRange = z.infer<typeof parameterRange>;
const nodeKey = z.string().min(1).max(1024);
export const scopeChange = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("add"),
    kind: z.enum(["refines", "exception"]),
    from: nodeKey,
    to: nodeKey,
    scope: parameterRange,
  }),
  z.strictObject({
    action: z.literal("resolve"),
    left: z.string().min(1).max(8192),
    right: z.string().min(1).max(8192),
    decision: z.enum(["withdrawLeft", "withdrawRight", "compatible"]),
    reason: z.string().trim().min(1).max(2048),
  }),
]);
export const scopeRecord = z.strictObject({ expectedSequence: z.number().int().nonnegative(), change: scopeChange });
export function intersectRange(a: ParameterRange, b: ParameterRange) {
  if (a.parameter !== b.parameter) return;
  const lower = Math.max(a.lower, b.lower),
    upper = Math.min(a.upper, b.upper);
  if (lower < upper) return { parameter: a.parameter, lower, upper };
}
// Two exceptions replacing the same model require adjudication in the overlap.
// Ordinary refinements may coexist unless their sources contradict one another.
export function scopeConflicts(edges: Iterable<GraphEdge>) {
  const groups = new Map<string, GraphEdge[]>(),
    opposed = new Set<string>();
  for (const edge of edges) {
    if (edge.withdrawnAt) continue;
    if (edge.kind === "contradicts") opposed.add(JSON.stringify([edge.from, edge.to]));
    if (!edge.scope) continue;
    const key = JSON.stringify([edge.to, edge.scope.parameter]);
    const group = groups.get(key) ?? [];
    group.push(edge);
    groups.set(key, group);
  }
  const conflicts = [];
  for (const group of groups.values()) {
    group.sort((a, b) => a.scope!.lower - b.scope!.lower || a.createdSeq - b.createdSeq);
    for (let i = 0; i < group.length; i++) {
      const a = group[i];
      for (let j = i + 1; j < group.length; j++) {
        const b = group[j];
        if (b.scope!.lower >= a.scope!.upper) break;
        if (a.from === b.from || a.compatibleWith?.includes(b.id) || b.compatibleWith?.includes(a.id)) continue;
        if (
          (a.kind !== "exception" || b.kind !== "exception") &&
          !opposed.has(JSON.stringify([a.from, b.from])) &&
          !opposed.has(JSON.stringify([b.from, a.from]))
        )
          continue;
        const scope = intersectRange(a.scope!, b.scope!);
        if (scope) conflicts.push({ left: a, right: b, scope });
      }
    }
  }
  return conflicts;
}
