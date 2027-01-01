import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Project } from "../packages/storage/src/index.ts";
import { previewImpact } from "../packages/domain/src/impact.ts";
import { scopeConflicts } from "../packages/contracts/src/graph.ts";

test("scoped refinements retain alternative paths, handle cycles and replay conflict decisions", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-scopes-"));
  let p = new Project(dir);
  t.after(() => {
    p.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const id of ["A", "B", "C", "D", "E", "F"])
    p.commit({
      requestId: randomUUID(),
      type: "GraphNodeUpserted",
      data: { id, label: id, kind: "hypothesis", data: {} },
    });
  const scope = (lower: number, upper: number) => ({ parameter: "temperature/K", lower, upper });
  function change(data: Record<string, unknown>) {
    return p.commit({
      type: "GraphScopeChanged",
      requestId: randomUUID(),
      data: { expectedSequence: p.events.length, change: data },
    });
  }
  function add(from: string, to: string, l: number, u: number, kind = "refines") {
    change({ action: "add", kind, from, to, scope: scope(l, u) });
  }
  assert.throws(() => add("B", "A", 3, 3));
  add("B", "A", 0, 10);
  add("B", "A", 20, 30);
  assert.throws(() => add("B", "A", 20, 30));
  add("A", "B", 1, 8);
  add("C", "B", 10, 20);
  add("D", "B", 25, 35);
  const impact = (lower: number, upper: number) =>
    previewImpact(p.graphSnapshot(), "A", scope(lower, upper)).map(step => step.id);
  assert.deepEqual(impact(0, 30), ["B", "D"]);
  assert.deepEqual(impact(1, 10), ["B"]);
  assert.deepEqual(impact(10, 20), []);
  add("E", "A", 20, 30, "exception");
  add("F", "A", 30, 40, "exception");
  const pending = () => p.pendingInboxItems().filter(item => item.kind === "scope");
  assert.equal(pending().length, 0);
  add("F", "A", 25, 27, "exception");
  assert.equal(pending().length, 1);
  const before = pending();
  p.close();
  p = new Project(dir);
  assert.deepEqual(pending(), before);
  const [{ left, right, scope: range }] = scopeConflicts(p.graphSnapshot().edges);
  assert.deepEqual(range, scope(25, 27));
  const decision = {
    action: "resolve",
    left: left.id,
    right: right.id,
    decision: "withdrawRight",
    reason: "Outside validated range",
  };
  change(decision);
  assert.throws(() => change(decision));
  assert.equal(pending().length, 0);
  p.close();
  p = new Project(dir);
  assert.equal(pending().length, 0);
  assert.deepEqual(impact(25, 26), ["B", "E", "D"]);
  assert.deepEqual(impact(30, 31), ["F"]);
});
