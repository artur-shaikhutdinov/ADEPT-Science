import {
  canonical,
  digest,
  ServiceError,
  type ComparisonSnapshot,
  type ComparisonSnapshotInput,
  type ResourceComparison,
  type StoredComparison,
} from "../../../packages/contracts/src/index.ts";
import type { Project } from "../../../packages/storage/src/index.ts";
import { field } from "../../../packages/harness/src/json-field.ts";

export function lookupSnapshot(project: Project, snapshotId: string): ComparisonSnapshot {
  const event = project.events.find(e => e.type === "ComparisonSnapshotCreated" && e.data.digest === snapshotId);
  if (!event) throw new ServiceError("ARTIFACT_NOT_FOUND", "Unknown comparison snapshot");
  // A snapshot is a report that storeSnapshot() wrote; its digest is checked below.
  const report = JSON.parse(project.bytes(snapshotId).toString()) as StoredComparison;
  if (report.ownerProjectId !== project.projectId || digest(canonical(report)) !== snapshotId)
    throw new ServiceError("CORRUPT_STORE", "Comparison snapshot integrity failure");
  return { snapshotId, report };
}
export function replaySnapshot(project: Project, requestId: string, input: ComparisonSnapshotInput) {
  const event = project.events.find(e => e.requestId === requestId);
  if (!event) return;
  if (
    event.type !== "ComparisonSnapshotCreated" ||
    field(event.data.data, "commandDigest") !== digest(canonical(input))
  )
    throw new ServiceError("REQUEST_ID_REUSED", "Request ID reused");
  return lookupSnapshot(project, String(event.data.digest));
}
export function storeSnapshot(
  project: Project,
  requestId: string,
  input: ComparisonSnapshotInput,
  result: Pick<ResourceComparison, "allowed" | "reason" | "quantity" | "table"> & Record<string, unknown>,
) {
  const prior = replaySnapshot(project, requestId, input);
  if (prior) return prior;
  const { table, ...summary } = result;
  if (!result.allowed || result.reason || (!table && !result.quantity?.unitsCompatible))
    throw new ServiceError("INVALID_REQUEST", "A compatible numerical comparison is required");
  const report = {
    ...summary,
    algorithm: "adept.compare.1",
    direction: "B-A",
    confirmed: input.confirmed,
    ...(table ? { table: { counts: table.counts, first100: table.rows.slice(0, 100) } } : {}),
  };
  const snapshotId = project.json(report);
  if (project.events.some(e => e.type === "ComparisonSnapshotCreated" && e.data.digest === snapshotId))
    return lookupSnapshot(project, snapshotId);
  const edges = input.refs.flatMap(ref =>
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
  return { snapshotId, report: report as unknown as StoredComparison };
}
