import { parameterRange, scopeRecord } from "../graph.ts";
import { z } from "zod";
import type {
  AdversarialReview,
  ArtifactContent,
  AttemptTerminalRecord,
  ComparisonReport,
  FrozenSnapshot,
  GraphEdge,
  GraphNode,
  GraphSnapshot,
  LineageChain,
  ReproducibilityVerification,
  ResultManifest,
  ReviewObjection,
  SandboxReport,
  StaleExplanation,
  TypedArtifactRef,
  VerificationCheck,
} from "../browser.ts";
import { returns, optional, text, requiredText, numeric, requiredTextOrNumber, projectId, filter } from "./shared.ts";

/** Which artifact. A client may send the whole entry of `graph.artifacts.list`. */
const artifactKey = { attemptId: text("attemptId"), artifactId: text("artifactId"), digest: text("digest") };

/** A committed result with what it was computed from and what was said about it since. */
export type AttemptEvidence = {
  manifest: ResultManifest;
  /** The small text artifacts, by artifact ID: JSON is parsed. */
  artifactPayloads: Record<string, unknown>;
  /** Parsed if it is JSON, like `environment`. */
  input: unknown;
  source: string;
  environment: unknown;
  staleExplanation?: StaleExplanation;
  reproducibilityVerifications?: ReproducibilityVerification[];
  snapshot?: FrozenSnapshot;
  sandbox?: SandboxReport;
  terminal?: AttemptTerminalRecord;
  verifications?: VerificationCheck[];
  reviews?: AdversarialReview[];
  objections?: ReviewObjection[];
};

/** An artifact of a committed result. The attempt, the ID and the digest together find it again. */
export type ArtifactListItem = {
  projectId: string;
  attemptId: string;
  /** The digest of the inputs of the result. */
  inputRevision: string;
} & Pick<TypedArtifactRef, "artifactId" | "digest" | "label" | "kind">;

/** What depends on a node, as a tree: every step names its parent. */
export type GraphImpact = {
  /** The project as the request named it: its ID or its root directory. */
  projectId: string;
  sequence: number;
  nodeId: string;
  affected: {
    id: string;
    parent: string;
    depth: number;
    edgeId: string;
    kind: GraphEdge["kind"];
    /** The other ways that lead to the node. */
    additional?: { parent: string; edgeId: string; kind: GraphEdge["kind"] }[];
  }[];
};

/** `project.evidence` and `graph.evidence.get` are the same method. */
const evidence = returns<AttemptEvidence & { svg?: unknown; lineage: LineageChain }>()({
  params: z.object({ projectId, attemptId: requiredTextOrNumber("attemptId") }),
  normalize: fields => ({ ...fields, attemptId: fields.attemptId || fields.resultId }),
  errors: ["PROJECT_NOT_OPEN", "ATTEMPT_NOT_FOUND", "CORRUPT_STORE", "RECOVERY_REQUIRED"],
});

export const graphMethods = {
  "graph.artifacts.list": returns<{ items: ArtifactListItem[]; total: number }>()({
    params: z.object({ projectId, attemptId: filter("attemptId"), offset: optional(numeric("offset")) }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "graph.artifact.describe": returns<{ artifact: TypedArtifactRef; lineage: LineageChain }>()({
    params: z.object({ projectId, ...artifactKey }),
    errors: ["PROJECT_NOT_OPEN", "ARTIFACT_NOT_FOUND", "RECOVERY_REQUIRED"],
  }),
  "graph.artifact.lineage": returns<LineageChain>()({
    params: z.object({ projectId, ...artifactKey }),
    errors: ["PROJECT_NOT_OPEN", "ARTIFACT_NOT_FOUND", "RECOVERY_REQUIRED"],
  }),
  "graph.artifact.get": returns<ArtifactContent>()({
    params: z.object({
      projectId,
      attemptId: text("attemptId"),
      artifactId: text("artifactId"),
      /** `content` if left out. Which other parts there are depends on the kind of the artifact. */
      part: optional(text("part")),
      /** Null is refused: the client wanted a check and had nothing to compare with. */
      expectedDigest: text("expectedDigest").optional(),
      offset: optional(z.number({ error: "offset must be a number" })),
      length: optional(z.number({ error: "length must be a number" })),
      encoding: optional(z.enum(["base64", "utf8"], { error: "encoding must be base64 or utf8" })),
    }),
    errors: [
      "PROJECT_NOT_OPEN",
      "ATTEMPT_NOT_FOUND",
      "ARTIFACT_NOT_FOUND",
      "EXTERNAL_DATA_MISSING",
      "RESOURCE_LIMIT_EXCEEDED",
      "CORRUPT_STORE",
    ],
  }),
  "project.evidence": evidence,
  "graph.evidence.get": evidence,
  /** Refuses unknown fields, like `science.*`. */
  "graph.scope.update": returns<{ sequence: number }>()({
    params: z.strictObject({
      projectId,
      requestId: requiredText("requestId").pipe(z.string().max(160)),
      ...scopeRecord.shape,
    }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED", "CONFIG_CONFLICT", "REQUEST_ID_REUSED"],
  }),
  "graph.impact": returns<GraphImpact>()({
    params: z.strictObject({
      projectId,
      scope: parameterRange.optional(),
      nodeId: requiredText("nodeId").max(1024, { error: "nodeId must have at most 1024 characters" }),
    }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  "graph.snapshot": returns<GraphSnapshot>()({
    params: z.object({ projectId }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  "graph.query": returns<{ nodes: GraphNode[] }>()({
    params: z.object({
      projectId,
      kind: filter("kind"),
      freshness: filter("freshness"),
      status: filter("status"),
      bindingId: filter("bindingId"),
    }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  "graph.node.get": returns<{ node: GraphNode; edges: GraphEdge[] }>()({
    params: z.object({ projectId, nodeId: requiredTextOrNumber("nodeId") }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  /** `nodeId` is a node, a binding, an attempt or a digest. Each may also come under its own name. */
  "graph.lineage.get": returns<LineageChain>()({
    params: z.object({ projectId, nodeId: requiredTextOrNumber("nodeId") }),
    normalize: fields => ({
      ...fields,
      nodeId: fields.nodeId || fields.bindingId || fields.digest || fields.attemptId,
    }),
    errors: ["PROJECT_NOT_OPEN", "ATTEMPT_NOT_FOUND", "RECOVERY_REQUIRED"],
  }),
  "graph.compare": returns<ComparisonReport>()({
    params: z.object({
      projectId,
      leftId: requiredTextOrNumber("leftId"),
      rightId: requiredTextOrNumber("rightId"),
    }),
    errors: ["PROJECT_NOT_OPEN", "ATTEMPT_NOT_FOUND", "RECOVERY_REQUIRED"],
  }),
};
