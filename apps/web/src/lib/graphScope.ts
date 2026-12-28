import type { GraphSnapshot, GraphNode } from "../../../../packages/contracts/src/browser.ts";

export type GraphMode = "overview" | "result" | "manuscript" | "hypotheses" | "history" | "impact";
export type GraphView = { mode: GraphMode; rootId?: string };
type Scope = Exclude<GraphMode, "overview" | "impact">;

/** The graph as it is shown: the host knows a project by its ID only, so its node gets the name that the window gives it. */
export function withProjectNames(graph: GraphSnapshot, nameOf: (projectId: string) => string | undefined) {
  const nodes = graph.nodes.map(n => (n.kind === "project" ? { ...n, label: nameOf(n.label) ?? n.label } : n));
  return { ...graph, nodes };
}

export function graphRoots(graph: GraphSnapshot, mode: GraphMode) {
  const revisions = new Set<string>();
  const replaced = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.kind === "supersedes" || edge.kind === "branchedFrom" || edge.kind === "historicalReference") {
      revisions.add(edge.from);
      if (edge.kind !== "historicalReference") revisions.add(edge.to);
      if (edge.kind === "supersedes") replaced.add(edge.to);
    }
  }
  return graph.nodes
    .filter(n => {
      switch (mode) {
        case "result":
          return n.kind === "attempt";
        case "manuscript":
          return n.kind === "manuscript_fragment" && !replaced.has(n.id);
        case "hypotheses":
          return ["question", "hypothesis", "dead_end"].includes(n.kind);
        case "history":
          return revisions.has(n.id);
        default:
          return false;
      }
    })
    .sort((a, b) => b.createdSeq - a.createdSeq);
}

// Walk dependencies from one selected root. Shared dataset, binding and citation
// nodes must never drag unrelated studies into a manuscript or result view.
export function graphScope(graph: GraphSnapshot, mode: Scope, root: GraphNode | undefined, depth: 1 | 2 | 3 | "all") {
  const ids = new Set<string>();
  const edgeIds = new Set<string>();
  if (!root) return { ids, edgeIds };
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  const next = new Map<string, { to: string; edge: string }[]>();
  const link = (from: string, to: string, edge: string) => {
    const links = next.get(from) ?? [];
    links.push({ to, edge });
    next.set(from, links);
  };
  for (const e of graph.edges) {
    const a = nodes.get(e.from),
      b = nodes.get(e.to);
    if (!a || !b) continue;
    const historic = e.kind === "supersedes" || e.kind === "branchedFrom" || e.kind === "historicalReference";
    if (mode === "history") {
      if (historic && e.kind !== "historicalReference") {
        link(a.id, b.id, e.id);
        link(b.id, a.id, e.id);
      }
      continue;
    }
    if (mode === "hypotheses") {
      if (e.kind === "supersedes") continue;
      const branch = (node: GraphNode) => ["hypothesis", "dead_end", "question", "claim"].includes(node.kind);
      if (branch(a)) link(a.id, b.id, e.id);
      if (branch(b)) link(b.id, a.id, e.id);
      continue;
    }
    if (historic) continue;
    if (mode === "manuscript" && a.kind === "publication" && b.kind === "manuscript_fragment") {
      link(b.id, a.id, e.id);
    } else if (["verifies", "reviews", "contradicts", "binds", "supports"].includes(e.kind)) {
      link(b.id, a.id, e.id);
    } else if (e.kind !== "resolvedBy") {
      link(a.id, b.id, e.id);
    }
  }
  ids.add(root.id);
  const queue = [{ id: root.id, d: 0 }];
  for (let i = 0; i < queue.length; i++) {
    const { id, d } = queue[i]!;
    if (depth !== "all" && d >= depth) continue;
    for (const n of next.get(id) ?? []) {
      edgeIds.add(n.edge);
      if (ids.has(n.to)) continue;
      ids.add(n.to);
      queue.push({ id: n.to, d: d + 1 });
    }
  }
  if (mode === "history") {
    // One hop of evidence per revision, without following the evidence's own history.
    const revisions = new Set(ids);
    for (const e of graph.edges) {
      if (
        revisions.has(e.from) &&
        ["binds_manuscript", "historicalReference", "cites", "dependsOn", "derivedFrom"].includes(e.kind) &&
        nodes.has(e.to)
      ) {
        ids.add(e.to);
        edgeIds.add(e.id);
      }
    }
  }
  return { ids, edgeIds };
}
