// The comparison of two results, figures or tables, which may be in different projects: `comparison.*` and
// `graph.compare.v2`. `graph.compare`, which compares two runs of one project, is in graph.ts.
import { comparisonBlocker } from "../../../../packages/contracts/src/browser.ts";
import {
  ServiceError,
  type ComparisonAttemptSide,
  type ResourceComparison,
  type RpcParamsOf,
} from "../../../../packages/contracts/src/index.ts";
import type { ScienceWorkerClient } from "../../../../packages/science/src/index.ts";
import type { Project } from "../../../../packages/storage/src/index.ts";
import { lookupSnapshot, replaySnapshot, storeSnapshot } from "../comparisonSnapshot.ts";
import { compareTables, dataRpc, prepareComparison, source as tableSource, sourceKind } from "../data.ts";
import { refreshComparisonSide, snapshotEvidence } from "../paper.ts";
import type { ProjectHost, ProjectRuntime, RpcCall, RpcHandlers } from "./shared.ts";

export type ComparisonHost = ProjectHost<"project"> & {
  /** The open projects by ID. A snapshot also has an answer when the project of a side is not open. */
  projects: { get: (projectId: string) => Pick<ProjectRuntime, "project"> | undefined };
  /** Compares two quantities, with their units. */
  science: Pick<ScienceWorkerClient, "call">;
};

// What a comparison reads from each of its two sides: an artifact of a run, or a dataset revision as a table.
type CompareResource = {
  kind: string;
  value?: unknown;
  semanticId?: string;
  seriesDigest?: string;
  xAxis?: { semanticId?: string };
  yAxis?: { semanticId?: string };
  columns?: { id: string; type: string; semanticId?: string }[];
  [key: string]: unknown;
};
type CompareParams = Omit<RpcParamsOf<"graph.compare.v2">, "projectId">;
type CompareSide = { artifact: CompareResource; status: ComparisonAttemptSide | null };

export function comparisonHandlers(host: ComparisonHost) {
  /** The report of `graph.compare.v2`, which a snapshot keeps too, and the project of each side. */
  async function compare(owner: Project, { refs, query, confirmed, operationKey }: CompareParams) {
    const projects = refs.map(ref => {
      const project = host.requireProject(ref.projectId).project;
      if (project.projectId !== ref.projectId) throw new ServiceError("PROJECT_MISMATCH", "Use project ID");
      return project;
    });
    const kinds = refs.map(sourceKind);
    const sides = projects.map((project, i): CompareSide | null => {
      const ref = refs[i];
      if (kinds[i] === "dataset") return null;
      const attemptId = ref.attemptId ?? "";
      const m = project.results.get(attemptId);
      const artifact = m?.artifacts.find(a => a.artifactId === ref.artifactId && a.digest === ref.digest);
      if (!m || !artifact || ref.inputRevision !== m.attempt.inputRevision)
        throw new ServiceError("ARTIFACT_NOT_FOUND", "Resource changed");
      return { artifact, status: project.compare(attemptId, attemptId).left };
    });
    for (const [i, side] of sides.entries())
      if (!side) {
        const d = tableSource(projects[i], refs[i]);
        if (d.schemaDigest !== refs[i].schemaDigest)
          throw new ServiceError("INVALID_REQUEST", "Dataset schema mismatch");
        sides[i] = { artifact: { ...d, kind: "table" }, status: null };
      }
    // Every side is set now: the loop above filled in each dataset.
    const present = sides.filter(s => s !== null);
    const identity = (ref: CompareParams["refs"][number], i: number) =>
      JSON.stringify(
        kinds[i] === "dataset"
          ? [ref.projectId, "dataset", ref.datasetId, ref.revision]
          : [ref.projectId, "artifact", ref.attemptId, ref.artifactId],
      );
    if (identity(refs[0], 0) === identity(refs[1], 1))
      throw new ServiceError("INVALID_REQUEST", "Select distinct resources");
    const [a, b] = present.map(s => s.artifact);
    const blocker = comparisonBlocker(present.map(s => s.status));
    const allowed = !blocker;
    const report: ResourceComparison = {
      schema: "adept.comparison.v2",
      ownerProjectId: owner.projectId,
      refs,
      sequence: projects.map(x => x.events.length),
      statuses: present.map(s => s.status),
      allowed,
    };
    if (blocker) report.reason = blocker;
    if (a.kind === b.kind && a.kind === "quantity" && allowed) {
      if (a.value == null || b.value == null) report.reason = "missing_value";
      else if (!(a.semanticId && a.semanticId === b.semanticId) && !confirmed) report.reason = "confirm_semantics";
      else
        report.quantity = (
          await host.science.call<{ items: NonNullable<ResourceComparison["quantity"]>[] }>("quantity.compare", {
            pairs: [[a, b]],
          })
        ).items[0];
    }
    if (allowed && query && [a.kind, b.kind].includes("figure") && [a.kind, b.kind].includes("table")) {
      const i = a.kind === "figure" ? 0 : 1;
      const fig = i === 0 ? a : b,
        table = i === 0 ? b : a;
      const { seriesId, x, y, confirmAxes } = query;
      if (!fig.seriesDigest || !fig.xAxis || !fig.yAxis || !seriesId || x === y || !confirmAxes)
        throw new ServiceError("INVALID_REQUEST", "Confirm numeric axes and select a series");
      for (const [id, axis] of [
        [x, fig.xAxis],
        [y, fig.yAxis],
      ] as const) {
        const col = table.columns?.find(c => c.id === id);
        if (
          !col ||
          !["integer", "number"].includes(col.type) ||
          (col.semanticId && axis.semanticId && col.semanticId !== axis.semanticId)
        )
          throw new ServiceError("INVALID_REQUEST", "Incompatible axis or column");
      }
      const pair = (name: string, id: unknown) => (i === 0 ? [name, id] : [id, name]);
      report.query = { seriesId, x, y, confirmAxes: true, keys: [pair("x", x)], columns: [pair("y", y)] };
      report.seriesDigest = fig.seriesDigest;
      report.axes = [fig.xAxis, fig.yAxis];
      report.table = await prepareComparison(owner, projects, { refs, query: report.query, operationKey });
    }
    if (a.kind === "table" && b.kind === "table" && allowed && query) {
      report.columns = [a.columns, b.columns];
      report.query = query;
      report.table = await prepareComparison(owner, projects, { refs, query, operationKey });
    }
    return { report, projects };
  }

  /** `comparison.prepare` and `comparison.resolve` are the same method. */
  const report = async ({ projectId, ...params }: RpcParamsOf<"graph.compare.v2">) =>
    (await compare(host.requireProject(projectId).project, params)).report;

  /** What is done with the table of a comparison. Only the local client may name a file for it. */
  const compared =
    (method: string) =>
    ({ projectId, ...params }: { projectId: string; token: string }, { conn }: RpcCall) =>
      compareTables(host.requireProject(projectId).project, [], method, params, conn.transport === "ipc");

  return {
    mapped: {
      "graph.compare.v2": report,
      "comparison.prepare": report,
      "comparison.resolve": report,
      "comparison.cancel": ({ projectId, ...operation }) =>
        dataRpc(host.requireProject(projectId).project, "data.operation.cancel", operation),
      "comparison.page": compared("comparison.page"),
      "comparison.export": compared("comparison.export"),
      "comparison.release": compared("comparison.release"),
      "comparison.snapshot.create": async ({ projectId, requestId, ...input }) => {
        const owner = host.requireProject(projectId).project;
        if (!requestId) throw new ServiceError("INVALID_REQUEST", "Snapshot requires requestId");
        const prior = replaySnapshot(owner, requestId, input);
        if (prior) return prior;
        const { report, projects } = await compare(owner, input);
        try {
          if (projects.some((project, i) => project.events.length !== report.sequence[i]))
            throw new ServiceError("REVIEW_CONFLICT", "Source changed during comparison");
          report.evidence = input.refs.map((ref, i) =>
            "attemptId" in ref ? snapshotEvidence(projects[i], ref) : null,
          );
          return storeSnapshot(owner, requestId, input, report);
        } finally {
          if (report.table?.token) await compareTables(owner, [], "comparison.release", { token: report.table.token });
        }
      },
      "comparison.snapshot.list": ({ projectId }) => {
        return host
          .requireProject(projectId)
          .project.events.filter(e => e.type === "ComparisonSnapshotCreated")
          .map(e => ({ snapshotId: String(e.data.digest), sequence: e.seq, label: String(e.data.label) }));
      },
      "comparison.snapshot.sources": ({ projectId, snapshotId }) => {
        const { report } = lookupSnapshot(host.requireProject(projectId).project, snapshotId);
        const sides = report.refs.map((ref, index) => {
          const binding = report.evidence?.[index]?.binding;
          if (!binding) return { state: "unresolved" };
          const rt = host.projects.get(ref.projectId);
          if (!rt || rt.project.projectId !== ref.projectId) return { state: "missing_source" };
          return refreshComparisonSide(rt.project, binding);
        });
        return { sides };
      },
      "comparison.snapshot.get": ({ projectId, snapshotId }) =>
        lookupSnapshot(host.requireProject(projectId).project, snapshotId),
      "comparison.snapshot.verify": ({ projectId, snapshotId }) => {
        lookupSnapshot(host.requireProject(projectId).project, snapshotId);
        return { snapshotId, integrity: "verified" };
      },
    } satisfies Partial<RpcHandlers>,
  };
}
