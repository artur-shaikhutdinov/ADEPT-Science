import type { GraphNode, GraphEdge, GraphSnapshot } from "../../contracts/src/browser.ts";

export type ImpactStep = {
  id: string;
  parent: string;
  edge: GraphEdge;
  depth: number;
  additional?: { parent: string; edgeId: string; kind: GraphEdge["kind"] }[];
};

/**
 * Keep the predecessor tree compact even for long dependency chains. `citations` are edges of nodes that depend on `root`
 * too, although they name another node.
 */
export function impactTree(
  nodes: Map<string, GraphNode>,
  edges: Iterable<GraphEdge>,
  root: string,
  citations: GraphEdge[] = [],
) {
  if (!nodes.has(root)) return [];
  const outgoing = new Map<string, GraphEdge[]>([[root, [...citations]]]);
  const previous = new Set<string>();
  const remaining = new Map<string, Set<string>>();
  const eligible = (id: string) => {
    const node = nodes.get(id);
    return node && node.kind !== "dead_end" && node.freshness !== "stale";
  };
  for (const edge of edges) {
    let source = edge.to;
    if (edge.kind === "supersedes" && nodes.get(edge.to)?.kind === "manuscript_fragment") previous.add(edge.to);
    switch (edge.kind) {
      case "produced":
      case "supports":
        source = edge.from;
        if (edge.kind === "supports" && eligible(source)) {
          const group = remaining.get(edge.to) ?? new Set<string>();
          group.add(source);
          remaining.set(edge.to, group);
        }
        break;
      case "verifies":
        if (nodes.get(edge.from)?.kind !== "review") continue;
        break;
      case "derivedFrom":
      case "dependsOn":
      case "consumed":
      case "cites":
      case "reviews":
      case "binds_manuscript":
      case "producedBy":
        break;
      default:
        continue;
    }
    const list = outgoing.get(source) ?? [];
    list.push(edge);
    outgoing.set(source, list);
  }
  const seen = new Set([root]);
  const steps: ImpactStep[] = [];
  const byId = new Map<string, ImpactStep>();
  const queue = [{ id: root, depth: 0 }];
  for (let i = 0; i < queue.length; i++) {
    const { id: parent, depth } = queue[i];
    for (const edge of outgoing.get(parent) ?? []) {
      const id = edge.from === parent ? edge.to : edge.from;
      if (previous.has(id)) continue;
      if (seen.has(id)) {
        // Several artifacts may bind the same revision. Retain every forward
        // dependency without revisiting a node or following a cycle backwards.
        const target = byId.get(id);
        if (target && target.depth > depth && edge.id !== target.edge.id)
          (target.additional ??= []).push({ parent, edgeId: edge.id, kind: edge.kind });
        continue;
      }
      if (edge.kind === "supports") {
        const group = remaining.get(id);
        group?.delete(parent);
        if (group?.size) continue;
      }
      const node = nodes.get(id);
      if (!node || node.kind === "dead_end" || (node.kind === "manuscript_fragment" && node.data?.historical === true))
        continue;
      seen.add(id);
      const step = { id, parent, edge, depth: depth + 1 };
      byId.set(id, step);
      steps.push(step);
      queue.push(step);
    }
  }
  return steps;
}

/**
 * What cites the result of an attempt that is accepted on a binding: the `binds_manuscript` edges to its artifacts, and to
 * the comparisons made with them. A historical citation has another kind of edge or is left out by `impactTree`.
 */
function citationsOf(nodes: Map<string, GraphNode>, edges: GraphEdge[], bindingId: string, attemptId: string) {
  const cited = new Set<string>();
  for (const { id, kind, data } of nodes.values())
    if (kind === "artifact" && data.attemptId === attemptId && data.bindingId === bindingId) cited.add(id);
  const compared = edges.filter(e => e.kind === "derivedFrom" && e.from.startsWith("comparison:") && cited.has(e.to));
  for (const { from } of compared) cited.add(from);
  return edges.filter(e => e.kind === "binds_manuscript" && cited.has(e.to));
}

/**
 * What loses its basis when the acceptance of `attemptId` is withdrawn (#110): what depends on the binding, and the live
 * citations of the result. Not the attempt, its artifacts and the comparisons: they did not change, and a result that
 * counts as stale could not be accepted again.
 */
export function withdrawalImpact(
  nodes: Map<string, GraphNode>,
  edges: Iterable<GraphEdge>,
  bindingId: string,
  attemptId: string,
) {
  const all = [...edges];
  return impactTree(nodes, all, "binding:" + bindingId, citationsOf(nodes, all, bindingId, attemptId));
}

export function previewImpact(graph: GraphSnapshot, root: string) {
  return impactTree(new Map(graph.nodes.map(n => [n.id, n])), graph.edges, root).map(
    ({ id, parent, depth, edge, additional }) => ({ id, parent, depth, edgeId: edge.id, kind: edge.kind, additional }),
  );
}
