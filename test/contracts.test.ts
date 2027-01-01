import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { provenance } from "../src/contracts.ts";

test("notebook staleness follows the executed revision, including deleted and indirect inputs", () => {
  const a = { executionId: "A1", cell: "A", epoch: "1", revision: "k=4", predecessors: [] };
  const b = { ...a, executionId: "B1", cell: "B", revision: "v=k", predecessors: ["A1"] };
  const c = { ...b, executionId: "C1", cell: "C", revision: "plot(v)", predecessors: ["B1"] };
  const trace = [a, b, c, { ...a, executionId: "A2", revision: "k=9" }];
  const current = new Map([
    ["A", "k=9"],
    ["B", b.revision],
    ["C", c.revision],
    ["D", "unrelated"],
  ]);
  const inspect = () => {
    const result = provenance(trace, "C1", current);
    if (result.status === "unknown") assert.fail("expected the recorded dependency chain");
    return result.outdated;
  };
  const old = { cell: "A", executionId: "A1", revision: "k=4" };
  assert.deepEqual(inspect(), [{ ...old, currentRevision: "k=9" }]);
  current.delete("A");
  assert.deepEqual(inspect(), [{ ...old, currentRevision: null }]);
  current.set("A", "k=4");
  assert.deepEqual(inspect(), []);
});

test("kernel history only resolves ordered dependencies within the same instance and epoch", () => {
  const a = { executionId: "1", cell: "A", epoch: "1", kernelInstanceId: "kernel", revision: "k=4", predecessors: [] };
  const b = { ...a, executionId: "2", cell: "B", revision: "plot(k)", predecessors: ["1"] };
  const c = { ...b, executionId: "3", cell: "C", revision: "display()", predecessors: ["2"] };
  assert.equal(provenance([a, b, c], "3").status, "observed");
  assert.equal(provenance([{ ...a, dependencyKind: "conservative" }, b, c], "3").status, "conservative");
  for (const first of [
    { ...a, epoch: "0" },
    { ...a, kernelInstanceId: "other" },
    { ...a, predecessors: null },
    { ...a, revision: "" },
  ]) {
    assert.deepEqual(provenance([first, b, c], "3"), { status: "unknown" });
  }
  for (const history of [
    [a, b, c, a],
    [a, c, b],
    [a, b, { ...c, predecessors: ["2", "1"] }],
    [a, b, { ...c, predecessors: ["3"] }],
  ]) {
    assert.equal(provenance(history, "3").status, "unknown");
  }
});

test("editing A to k=9 without executing it preserves B's executed k=4 ancestor", () => {
  const steps = JSON.parse(readFileSync(new URL("../fixtures/notebook.json", import.meta.url), "utf8"));
  const workingCopy = { A: "k=9" };
  const result = provenance(steps, "B2");
  assert.equal(result.predecessors?.[0]?.revision, "k=4");
  assert.notEqual(result.predecessors?.[0]?.revision, workingCopy.A);
  assert.notEqual(result.execution?.executionId, "B1");
  assert.deepEqual(provenance(steps, "B3"), { status: "unknown" });
});
