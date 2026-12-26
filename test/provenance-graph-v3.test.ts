import assert from "node:assert/strict";
import test from "node:test";
import type { GraphEdge, GraphNode } from "../packages/contracts/src/browser.ts";
import { impactTree } from "../packages/domain/src/impact.ts";

function node(id: string, kind: GraphNode["kind"] = "claim"): GraphNode {
  return { id, kind, label: id, data: {}, createdSeq: 1, updatedSeq: 1, freshness: "current" };
}
function edge(from: string, to: string, kind: GraphEdge["kind"] = "dependsOn"): GraphEdge {
  return { id: from + "-" + to, from, to, kind, createdSeq: 1 };
}
test("Impact respects independent evidence, cycles, dead ends and replaced sources [US-033][US-084]", () => {
  const nodes = new Map(["a", "b", "c", "old", "new", "hist", "fork", "d"].map(id => [id, node(id)]));
  nodes.set("hist", { ...node("hist", "manuscript_fragment"), data: { historical: true } });
  nodes.set("d", node("d", "dead_end"));
  const edges = [
    edge("a", "c", "supports"),
    edge("b", "c", "supports"),
    edge("a", "c"),
    edge("old", "c", "cites"),
    edge("new", "old", "supersedes"),
    edge("fork", "old", "branchedFrom"),
    edge("hist", "old"),
    edge("d", "old"),
  ];
  assert.deepEqual(impactTree(nodes, edges, "a"), []);
  edges.push(edge("b", "a"));
  assert.deepEqual(
    impactTree(nodes, edges, "a").map(s => s.id),
    ["b", "c", "old"],
  );
  assert.ok([...nodes.values()].every(n => n.freshness === "current"));
});
test("Impact keeps a linear predecessor tree for a 10k-node chain", () => {
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  for (let i = 0; i < 10000; i++) {
    nodes.set(String(i), node(String(i)));
    if (i) edges.push(edge(String(i), String(i - 1)));
  }
  const result = impactTree(nodes, edges, "0");
  assert.equal(result.length, 9999);
  assert.equal(result.at(-1)?.depth, 9999);
});
import { graphSvg } from "../apps/web/src/lib/graphSvg.ts";
test("SVG labels are data, including markup and Unicode", () => {
  const svg = graphSvg([{ id: "old", position: { x: 20, y: 20 }, data: { label: "</text><script>& Ω" } }], []);
  assert.ok(!svg.includes("<script>"));
  assert.match(svg, /&lt;script&gt;&amp; Ω/);
});
test("Superseded manuscript revisions stay in history outside active impact", () => {
  const nodes = new Map(
    [node("a"), node("v1", "manuscript_fragment"), node("v2", "manuscript_fragment")].map(n => [n.id, n]),
  );
  const edges = [edge("v1", "a", "binds_manuscript"), edge("v2", "v1", "supersedes")];
  assert.deepEqual(impactTree(nodes, edges, "a"), []);
});
test("Three bindings retain all paths to a single impacted document", () => {
  const nodes = new Map(["R1", "value", "plot", "table", "paper"].map(id => [id, node(id)]));
  const edges = ["value", "plot", "table"].flatMap(id => [
    edge(id, "R1", "producedBy"),
    edge("paper", id, "binds_manuscript"),
  ]);
  const steps = impactTree(nodes, edges, "R1");
  assert.equal(steps.length, 4);
  const paper = steps.find(s => s.id === "paper")!;
  assert.deepEqual([paper.parent, ...paper.additional!.map(e => e.parent)], ["value", "plot", "table"]);
});
