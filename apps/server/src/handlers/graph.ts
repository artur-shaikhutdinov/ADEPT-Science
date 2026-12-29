// The research graph with the artifacts, evidence and lineage of its results: `graph.*` and `project.evidence`. Not here:
// `graph.compare.v2` (comparison.ts), and `graph.branch.*`, `graph.deadEnd.*` and `graph.epistemic.*` (manuscript.ts).
import { ServiceError, type ArtifactListItem, type RpcParamsOf } from "../../../../packages/contracts/src/index.ts";
import { previewImpact } from "../../../../packages/domain/src/impact.ts";
import type { ScienceWorkerClient } from "../../../../packages/science/src/index.ts";
import type { ProjectHost, RpcHandlers } from "./shared.ts";

/** The science worker converts the units of two results that are compared. */
export type GraphHost = ProjectHost<"project"> & { science: Pick<ScienceWorkerClient, "call"> };

export function graphHandlers(host: GraphHost) {
  /** `project.evidence` and `graph.evidence.get` are the same method. */
  function evidence({ projectId, attemptId }: RpcParamsOf<"project.evidence">) {
    const project = host.requireProject(projectId).project;
    // Also for an attempt that has not finished, or finished without a result.
    if (!project.results.has(attemptId)) throw new ServiceError("ATTEMPT_NOT_FOUND", "No committed result for attempt");
    const ev = project.evidence(attemptId);
    const fig = ev.manifest.artifacts.find(a => a.kind === "figure" && a.mediaType === "image/svg+xml");
    return {
      ...ev,
      svg: fig ? ev.artifactPayloads[fig.artifactId] : undefined,
      lineage: project.lineage(attemptId),
    };
  }

  return {
    mapped: {
      "graph.artifact.lineage": ({ projectId, attemptId, artifactId, digest }) => {
        const project = host.requireProject(projectId).project;
        const m = project.results.get(attemptId);
        if (!m?.artifacts.some(a => a.artifactId === artifactId && a.digest === digest))
          throw new ServiceError("ARTIFACT_NOT_FOUND", "Unknown artifact");
        return project.lineage("artifact:" + encodeURIComponent(attemptId) + ":" + encodeURIComponent(artifactId));
      },
      "graph.artifacts.list": ({ projectId, attemptId: only, offset }) => {
        const project = host.requireProject(projectId).project;
        const items: ArtifactListItem[] = [];
        for (const [attemptId, m] of project.results) {
          if (only && attemptId !== only) continue;
          for (const a of m.artifacts) {
            items.push({
              projectId: project.projectId,
              attemptId,
              inputRevision: m.attempt.inputRevision,
              artifactId: a.artifactId,
              digest: a.digest,
              label: a.label,
              kind: a.kind,
            });
          }
        }
        const start = Math.max(0, offset ?? 0);
        return { items: items.slice(start, start + 200), total: items.length };
      },
      "graph.artifact.describe": p => {
        const project = host.requireProject(p.projectId).project;
        for (const [attemptId, m] of project.results) {
          for (const a of m.artifacts) {
            if (attemptId === p.attemptId && a.artifactId === p.artifactId && a.digest === p.digest)
              return { artifact: a, lineage: project.lineage(attemptId) };
          }
        }
        throw new ServiceError("ARTIFACT_NOT_FOUND", "Unknown artifact");
      },
      "project.evidence": evidence,
      "graph.evidence.get": evidence,
      "graph.artifact.get": ({ projectId, ...p }) => host.requireProject(projectId).project.artifact(p),
      "graph.scope.update": ({ projectId, requestId, ...data }) => {
        const project = host.requireProject(projectId).project;
        return { sequence: project.commit({ requestId, type: "GraphScopeChanged", data }).seq };
      },
      "graph.impact": ({ projectId, nodeId, scope }) => {
        const graph = host.requireProject(projectId).project.graphSnapshot();
        if (!graph.nodes.some(n => n.id === nodeId)) throw new ServiceError("INVALID_REQUEST", "Unknown graph node");
        return { projectId, sequence: graph.sequence, nodeId, affected: previewImpact(graph, nodeId, scope) };
      },
      "graph.snapshot": ({ projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.project.graphSnapshot();
      },
      "graph.query": ({ projectId, ...filter }) => ({
        nodes: host.requireProject(projectId).project.queryGraph(filter),
      }),
      "graph.node.get": ({ projectId, nodeId }) => {
        const rt = host.requireProject(projectId);
        const snap = rt.project.graphSnapshot();
        const node = snap.nodes.find(n => n.id === nodeId);
        if (!node) throw new ServiceError("INVALID_REQUEST", "Unknown graph node: " + nodeId);
        const edges = snap.edges.filter(e => e.from === nodeId || e.to === nodeId);
        return { node, edges };
      },
      "graph.lineage.get": ({ projectId, nodeId }) => {
        const rt = host.requireProject(projectId);
        return rt.project.lineage(nodeId);
      },
      "graph.compare": async ({ projectId, leftId, rightId }) => {
        const rt = host.requireProject(projectId);
        const report = rt.project.compare(leftId, rightId);
        const rows = (report.scalarDiffs ?? []).filter(r => !r.reason || r.reason === "conversion_required");
        if (rows.length) {
          const pairs = rows.map(r => [
            // A row without a reason has a quantity on both sides, so both results exist.
            rt.project.results.get(leftId)?.artifacts.find(a => a.artifactId === r.leftId),
            rt.project.results.get(rightId)?.artifacts.find(a => a.artifactId === r.rightId),
          ]);
          try {
            const { items } = await host.science.call<{ items: Record<string, unknown>[] }>("quantity.compare", {
              pairs,
            });
            rows.forEach((r, i) =>
              Object.assign(r, { reason: undefined, delta: null, ratio: null, unitsCompatible: false }, items[i]),
            );
          } catch {
            for (const r of rows)
              Object.assign(r, {
                reason: "conversion_unavailable",
                delta: null,
                ratio: null,
                unitsCompatible: false,
              });
          }
          const q = report.primaryComparison;
          report.primaryDelta = q?.delta ?? null;
          report.primaryRatio = q?.ratio ?? null;
          report.primaryUnit = q?.deltaUnit ?? q?.leftUnit ?? null;
          report.unitsCompatible = !!q?.unitsCompatible;
        }
        return report;
      },
    } satisfies Partial<RpcHandlers>,
  };
}
