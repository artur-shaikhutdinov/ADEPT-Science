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
