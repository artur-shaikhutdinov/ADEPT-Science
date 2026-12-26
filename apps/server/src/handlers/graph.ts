// The research graph with the artifacts, evidence and lineage of its results: `graph.*` and `project.evidence`. Not here:
// `graph.compare.v2` (comparison.ts), and `graph.branch.*`, `graph.deadEnd.*` and `graph.epistemic.*`, which are still in
// `host.ts`.
import { z } from "zod";
import { ServiceError } from "../../../../packages/contracts/src/index.ts";
import { previewImpact } from "../../../../packages/domain/src/impact.ts";
import type { ScienceWorkerClient } from "../../../../packages/science/src/index.ts";
import { checkedParams } from "../rpc-params.ts";
import type { ProjectHost, UnmappedCall, UnmappedHandlers } from "./shared.ts";

/** The science worker converts the units of two results that are compared. */
export type GraphHost = ProjectHost<"project"> & { science: Pick<ScienceWorkerClient, "call"> };

export function graphHandlers(host: GraphHost) {
  /** `project.evidence` and `graph.evidence.get` are the same method. */
  function evidence({ p, projectId }: UnmappedCall) {
    const project = host.requireProject(projectId).project;
    const id = String(p.attemptId || p.resultId || "");
    const ev = project.evidence(id);
    const fig = ev.manifest.artifacts.find(a => a.kind === "figure" && a.mediaType === "image/svg+xml");
    return {
      ...ev,
      svg: fig ? ev.artifactPayloads[fig.artifactId] : undefined,
      lineage: project.lineage(id),
    };
  }

  return {
    unmapped: {
      "graph.artifact.lineage": ({ p, projectId }) => {
        const project = host.requireProject(projectId).project;
        const m = project.results.get(p.attemptId);
        if (!m?.artifacts.some(a => a.artifactId === p.artifactId && a.digest === p.digest))
          throw new ServiceError("ARTIFACT_NOT_FOUND", "Unknown artifact");
        return project.lineage("artifact:" + encodeURIComponent(p.attemptId) + ":" + encodeURIComponent(p.artifactId));
      },
      "graph.artifacts.list": ({ p, projectId }) => {
        const project = host.requireProject(projectId).project;
        const items = [];
        for (const [attemptId, m] of project.results) {
          if (p.attemptId && attemptId !== p.attemptId) continue;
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
        const offset = Math.max(0, Number(p.offset) || 0);
        return { items: items.slice(offset, offset + 200), total: items.length };
      },
      "graph.artifact.describe": ({ p, projectId }) => {
        const project = host.requireProject(projectId).project;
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
      "graph.artifact.get": ({ p, projectId }) => host.requireProject(projectId).project.artifact(p),
      "graph.impact": ({ p, projectId }) => {
        const { nodeId } = checkedParams(z.strictObject({ nodeId: z.string().min(1).max(1024) }), p);
        const graph = host.requireProject(projectId).project.graphSnapshot();
        if (!graph.nodes.some(n => n.id === nodeId)) throw new ServiceError("INVALID_REQUEST", "Unknown graph node");
        return { projectId, sequence: graph.sequence, nodeId, affected: previewImpact(graph, nodeId) };
      },
      "graph.snapshot": ({ projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.project.graphSnapshot();
      },
      "graph.query": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return {
          nodes: rt.project.queryGraph({
            ...(p.kind ? { kind: p.kind } : {}),
            ...(p.freshness ? { freshness: p.freshness } : {}),
            ...(p.status ? { status: p.status } : {}),
            ...(p.bindingId ? { bindingId: p.bindingId } : {}),
          }),
        };
      },
      "graph.node.get": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        const snap = rt.project.graphSnapshot();
        const nodeId = String(p.nodeId || "");
        const node = snap.nodes.find(n => n.id === nodeId);
        if (!node) throw new ServiceError("INVALID_REQUEST", "Unknown graph node: " + nodeId);
        const edges = snap.edges.filter(e => e.from === nodeId || e.to === nodeId);
        return { node, edges };
      },
      "graph.lineage.get": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.project.lineage(String(p.nodeId || p.bindingId || p.digest || p.attemptId || ""));
      },
      "graph.compare": async ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        const report = rt.project.compare(String(p.leftId || ""), String(p.rightId || ""));
        const rows = (report.scalarDiffs ?? []).filter(r => !r.reason || r.reason === "conversion_required");
        if (rows.length) {
          const pairs = rows.map(r => [
            // A row without a reason has a quantity on both sides, so both results exist.
            rt.project.results.get(p.leftId)?.artifacts.find(a => a.artifactId === r.leftId),
            rt.project.results.get(p.rightId)?.artifacts.find(a => a.artifactId === r.rightId),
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
    } satisfies UnmappedHandlers,
  };
}
