import type { GraphNode, GraphEdge, GraphSnapshot } from "../../contracts/src/browser.ts";

export type ImpactStep = {
  id: string;
  parent: string;
  edge: GraphEdge;
  depth: number;
  additional?: { parent: string; edgeId: string; kind: GraphEdge["kind"] }[];
};

// Keep the predecessor tree compact even for long dependency chains.
export function impactTree(nodes: Map<string, GraphNode>, edges: Iterable<GraphEdge>, root: string) {
  if (!nodes.has(root)) return [];
  const outgoing = new Map<string, GraphEdge[]>();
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

export function previewImpact(graph: GraphSnapshot, root: string) {
  return impactTree(new Map(graph.nodes.map(n => [n.id, n])), graph.edges, root).map(
    ({ id, parent, depth, edge, additional }) => ({ id, parent, depth, edgeId: edge.id, kind: edge.kind, additional }),
  );
}
