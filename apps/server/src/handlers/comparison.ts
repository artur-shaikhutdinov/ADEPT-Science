// The comparison of two results, figures or tables, which may be in different projects: `comparison.*` and
// `graph.compare.v2`. `graph.compare`, which compares two runs of one project, is in graph.ts.
import { comparisonBlocker } from "../../../../packages/contracts/src/browser.ts";
import { ServiceError, type ComparisonAttemptSide } from "../../../../packages/contracts/src/index.ts";
import type { ScienceWorkerClient } from "../../../../packages/science/src/index.ts";
import {
  lookupSnapshot,
  replaySnapshot,
  snapshotInput,
  storeSnapshot,
  type ComparisonReport,
} from "../comparisonSnapshot.ts";
import { compareTables, dataRpc, prepareComparison, source as tableSource, sourceKind } from "../data.ts";
import { refreshComparisonSide, snapshotEvidence } from "../paper.ts";
import type { RpcParams } from "../rpc-params.ts";
import type { ProjectHost, ProjectRuntime, UnmappedCall, UnmappedHandlers } from "./shared.ts";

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
type CompareSide = { artifact: CompareResource; status: ComparisonAttemptSide | null };

export function comparisonHandlers(host: ComparisonHost) {
  /**
   * `graph.compare.v2`, `comparison.prepare` and `comparison.resolve` are the same method. `comparison.snapshot.create`
   * makes the same report and keeps it.
   */
  async function compare({ method, p, projectId, requestId }: UnmappedCall) {
    const owner = host.requireProject(projectId).project;
    const input = method === "comparison.snapshot.create" ? snapshotInput.parse(p) : null;
    if (input) {
      const prior = replaySnapshot(owner, requestId, input);
      if (prior) return prior;
    }
    const refs = input?.refs ?? p.refs;
    if (!Array.isArray(refs) || refs.length !== 2) throw new ServiceError("INVALID_REQUEST", "Select two resources");
    const projects = refs.map(ref => {
      const project = host.requireProject(ref.projectId).project;
      if (project.projectId !== ref.projectId) throw new ServiceError("PROJECT_MISMATCH", "Use project ID");
      return project;
    });
    // From here on only `refs` counts, not `p.refs`: those of a snapshot have lost the fields that its schema does not know.
    const kinds = refs.map(sourceKind);
    const sides = projects.map((project, i): CompareSide | null => {
      const ref = refs[i];
      if (kinds[i] === "dataset") return null;
      const m = project.results.get(ref.attemptId);
      const artifact = m?.artifacts.find(a => a.artifactId === ref.artifactId && a.digest === ref.digest);
      if (!m || !artifact || ref.inputRevision !== m.attempt.inputRevision)
        throw new ServiceError("ARTIFACT_NOT_FOUND", "Resource changed");
      return { artifact, status: project.compare(ref.attemptId, ref.attemptId).left };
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
    const identity = (ref: RpcParams, i: number) =>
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
    const report: ComparisonReport = {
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
      else if (!(a.semanticId && a.semanticId === b.semanticId) && !p.confirmed) report.reason = "confirm_semantics";
      else
        report.quantity = (
          await host.science.call<{ items: NonNullable<ComparisonReport["quantity"]>[] }>("quantity.compare", {
            pairs: [[a, b]],
          })
        ).items[0];
    }
    if (allowed && p.query && [a.kind, b.kind].includes("figure") && [a.kind, b.kind].includes("table")) {
      const i = a.kind === "figure" ? 0 : 1;
      const fig = i === 0 ? a : b,
        table = i === 0 ? b : a;
      const { seriesId, x, y, confirmAxes } = p.query;
      if (!fig.seriesDigest || !fig.xAxis || !fig.yAxis || !seriesId || x === y || !confirmAxes)
        throw new ServiceError("INVALID_REQUEST", "Confirm numeric axes and select a series");
      for (const [id, axis] of [
        [x, fig.xAxis],
        [y, fig.yAxis],
      ]) {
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
      report.table = await prepareComparison(owner, projects, { ...p, refs, query: report.query });
    }
    if (a.kind === "table" && b.kind === "table" && allowed && p.query) {
      report.columns = [a.columns, b.columns];
      report.query = p.query;
      report.table = await prepareComparison(owner, projects, { ...p, refs });
    }
    if (input) {
      try {
        if (projects.some((project, i) => project.events.length !== report.sequence[i]))
          throw Error("Source changed during comparison");
        report.evidence = input.refs.map((ref, i) => ("attemptId" in ref ? snapshotEvidence(projects[i], ref) : null));
        return storeSnapshot(owner, requestId!, input, report);
      } finally {
        if (report.table?.token) await compareTables(owner, [], "comparison.release", { token: report.table.token });
      }
    }
    return report;
  }

  /** What is done with the table of a comparison. Only the local client may name a file for it. */
  const compared = ({ conn, method, p, projectId }: UnmappedCall) =>
    compareTables(host.requireProject(projectId).project, [], method, p, conn.transport === "ipc");

  return {
    unmapped: {
      "graph.compare.v2": compare,
      "comparison.prepare": compare,
      "comparison.resolve": compare,
      "comparison.cancel": ({ p, projectId }) =>
        dataRpc(host.requireProject(projectId).project, "data.operation.cancel", p),
      "comparison.page": compared,
      "comparison.export": compared,
      "comparison.release": compared,
      "comparison.snapshot.create": compare,
      "comparison.snapshot.list": ({ projectId }) => {
        return host
          .requireProject(projectId)
          .project.events.filter(e => e.type === "ComparisonSnapshotCreated")
          .map(e => ({ snapshotId: e.data.digest, sequence: e.seq, label: e.data.label }));
      },
      "comparison.snapshot.sources": ({ p, projectId }) => {
        const { report } = lookupSnapshot(host.requireProject(projectId).project, p);
        const sides = report.refs.map((ref, index) => {
          const binding = report.evidence?.[index]?.binding;
          if (!binding) return { state: "unresolved" };
          const rt = host.projects.get(ref.projectId);
          if (!rt || rt.project.projectId !== ref.projectId) return { state: "missing_source" };
          return refreshComparisonSide(rt.project, binding);
        });
        return { sides };
      },
      "comparison.snapshot.get": ({ p, projectId }) => lookupSnapshot(host.requireProject(projectId).project, p),
      "comparison.snapshot.verify": ({ p, projectId }) => {
        const snapshot = lookupSnapshot(host.requireProject(projectId).project, p);
        return { snapshotId: snapshot.snapshotId, integrity: "verified" };
      },
    } satisfies UnmappedHandlers,
  };
}
