import { test } from "node:test";
import assert from "node:assert/strict";
import type { GraphNode, GraphEdgeKind, GraphSnapshot } from "../packages/contracts/src/browser.ts";
import { graphRoots, graphScope } from "../apps/web/src/lib/graphScope.ts";

function fixture() {
  const graph: GraphSnapshot = { projectId: "qa", sequence: 0, target: "", bindings: [], nodes: [], edges: [] };
  function node(kind: GraphNode["kind"], id: string): GraphNode {
    const n = { kind, id, label: id, createdSeq: ++graph.sequence, updatedSeq: graph.sequence, data: {} };
    graph.nodes.push(n);
    return n;
  }
  function link(from: string, kind: GraphEdgeKind, to: string) {
    graph.edges.push({ id: String(++graph.sequence), kind, from, to, createdSeq: graph.sequence });
  }
  return { graph, node, link };
}

test("Graph views isolate shared citations, binding targets and historical evidence [US-051][US-084]", () => {
  const { graph, node, link } = fixture();
  const old = node("manuscript_fragment", "old");
  const main = node("manuscript_fragment", "main");
  node("manuscript_fragment", "other");
  node("citation", "ref");
  const result = node("attempt", "run");
  node("artifact", "value");
  node("binding", "target");
  node("attempt", "otherRun");
  node("check", "check");
  node("dataset", "dataset");
  link("main", "supersedes", "old");
  link("old", "cites", "ref");
  link("main", "cites", "ref");
  link("other", "cites", "ref");
  node("evidence", "snapshot");
  link("other", "historicalReference", "snapshot");
  link("old", "historicalReference", "snapshot");
  assert.ok(!graphRoots(graph, "history").some(n => n.id === "snapshot"));
  link("main", "binds_manuscript", "value");
  link("value", "producedBy", "run");
  link("run", "produced", "value");
  link("run", "targets", "target");
  link("otherRun", "targets", "target");
  link("check", "verifies", "run");
  link("run", "dependsOn", "dataset");
  assert.deepEqual(
    graphRoots(graph, "manuscript").map(n => n.id),
    ["other", "main"],
  );
  assert.deepEqual(graphScope(graph, "manuscript", main, 1).ids, new Set(["main", "ref", "value"]));
  const runIds = new Set(["run", "check", "value", "target", "dataset"]);
  assert.deepEqual(graphScope(graph, "result", result, "all").ids, runIds);
  assert.deepEqual(graphScope(graph, "manuscript", main, "all").ids, new Set([...runIds, "main", "ref"]));
  assert.deepEqual(graphScope(graph, "history", old, "all").ids, new Set(["old", "main", "ref", "value", "snapshot"]));
});

test("Graph hypothesis view follows branches both ways and terminates on cycles [US-033][US-084]", () => {
  const { graph, node, link } = fixture();
  node("hypothesis", "base");
  node("dead_end", "stop");
  const next = node("hypothesis", "next");
  node("hypothesis", "unrelated");
  node("evidence", "sample");
  link("stop", "derivedFrom", "base");
  link("next", "branchedFrom", "stop");
  link("base", "dependsOn", "next");
  link("sample", "supports", "next");
  link("sample", "supports", "unrelated");
  const view = graphScope(graph, "hypotheses", next, "all");
  assert.deepEqual(view.ids, new Set(["base", "stop", "next", "sample"]));
  assert.equal(view.edgeIds.size, 4);
  assert.equal(graphScope(graph, "history", undefined, 1).ids.size, 0);
});
