import { z } from "zod";
import { canonical, digest } from "../../../packages/contracts/src/index.ts";
import type { Project } from "../../../packages/storage/src/index.ts";
import { field } from "../../../packages/harness/src/json-field.ts";
import type { ComparisonAttemptSide } from "../../../packages/contracts/src/index.ts";
import type { snapshotEvidence } from "./paper.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().min(1).max(256);
const base = { projectId: id, digest: hash, label: z.string().optional(), kind: id };
const source = z.union([
  z.object({ ...base, attemptId: id, artifactId: id, inputRevision: id }),
  z.object({ ...base, datasetId: id, revision: z.number().int().positive(), schemaDigest: hash }),
]);
export const snapshotInput = z.strictObject({
  refs: z.tuple([source, source]),
  confirmed: z.boolean().default(false),
  query: z.record(z.string(), z.unknown()).nullish(),
});
// The report that handlers/comparison.ts builds for graph.compare.v2, comparison.prepare, comparison.resolve and
// comparison.snapshot.create; a snapshot keeps it without the full table.
export type ComparisonReport = {
  schema: "adept.comparison.v2";
  ownerProjectId: string;
  // The two resources as the request named them (validated by snapshotInput for a snapshot).
  refs: unknown[];
  sequence: number[];
  statuses: (ComparisonAttemptSide | null)[];
  allowed: boolean;
  reason?: string;
  quantity?: { unitsCompatible?: boolean; [key: string]: unknown };
  query?: unknown;
  seriesDigest?: string;
  axes?: unknown[];
  columns?: unknown[];
  table?: { token: string; counts: Record<string, number>; rows: Record<string, unknown>[] };
  evidence?: (ReturnType<typeof snapshotEvidence> | null)[];
};
// A report as storeSnapshot() keeps it: the first 100 differences instead of the comparison token.
export type StoredComparison = Omit<ComparisonReport, "table" | "refs"> & {
  refs: z.infer<typeof snapshotInput>["refs"];
  algorithm: string;
  direction: string;
  confirmed: boolean;
  table?: { counts: Record<string, number>; first100: Record<string, unknown>[] };
};
export function lookupSnapshot(project: Project, params: unknown) {
  const { snapshotId } = z.strictObject({ snapshotId: hash }).parse(params);
  const event = project.events.find(e => e.type === "ComparisonSnapshotCreated" && e.data.digest === snapshotId);
  if (!event) throw Error("Unknown comparison snapshot");
  // A snapshot is a report that storeSnapshot() wrote; its digest is checked below.
  const report = JSON.parse(project.bytes(snapshotId).toString()) as StoredComparison;
  if (report.ownerProjectId !== project.projectId || digest(canonical(report)) !== snapshotId)
    throw Error("Comparison snapshot integrity failure");
  return { snapshotId, report };
}
export function replaySnapshot(project: Project, requestId: string | undefined, input: unknown) {
  if (!requestId) throw Error("Snapshot requires requestId");
  const event = project.events.find(e => e.requestId === requestId);
  if (!event) return;
  if (
    event.type !== "ComparisonSnapshotCreated" ||
    field(event.data.data, "commandDigest") !== digest(canonical(input))
  )
    throw Error("Request ID reused");
  return lookupSnapshot(project, { snapshotId: event.data.digest });
}
export function storeSnapshot(
  project: Project,
  requestId: string,
  input: z.infer<typeof snapshotInput>,
  result: Pick<ComparisonReport, "allowed" | "reason" | "quantity" | "table"> & Record<string, unknown>,
) {
  const prior = replaySnapshot(project, requestId, input);
  if (prior) return prior;
  const { table, ...summary } = result;
  if (!result.allowed || result.reason || (!table && !result.quantity?.unitsCompatible))
    throw Error("A compatible numerical comparison is required");
  const report = {
    ...summary,
    algorithm: "adept.compare.1",
    direction: "B-A",
    confirmed: input.confirmed,
    ...(table ? { table: { counts: table.counts, first100: table.rows.slice(0, 100) } } : {}),
  };
  const snapshotId = project.json(report);
  if (project.events.some(e => e.type === "ComparisonSnapshotCreated" && e.data.digest === snapshotId))
    return lookupSnapshot(project, { snapshotId });
  const edges = input.refs.flatMap((ref: z.infer<typeof source>) =>
    ref.projectId === project.projectId
      ? [
          {
            kind: "derivedFrom",
            targetId:
              "attemptId" in ref
                ? "artifact:" + encodeURIComponent(ref.attemptId) + ":" + encodeURIComponent(ref.artifactId)
                : "ep:dataset:" + ref.datasetId + ":" + ref.revision,
          },
        ]
      : [],
  );
  project.commit({
    requestId,
    type: "ComparisonSnapshotCreated",
    data: {
      kind: "evidence",
      nodeId: "comparison:" + snapshotId,
      label:
        input.refs
          .map(ref => ("attemptId" in ref ? ref.attemptId : ref.datasetId))
          .join(" ↔ ")
          .slice(0, 450) +
        " · " +
        snapshotId.slice(0, 12),
      digest: snapshotId,
      data: { commandDigest: digest(canonical(input)) },
      edges,
    },
  });
  return { snapshotId, report };
}
