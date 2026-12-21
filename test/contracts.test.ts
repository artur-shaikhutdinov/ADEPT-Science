import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { provenance } from "../src/contracts.ts";

test("editing A to k=9 without executing it preserves B's executed k=4 ancestor", () => {
  const steps = JSON.parse(readFileSync(new URL("../fixtures/notebook.json", import.meta.url), "utf8"));
  const workingCopy = { A: "k=9" };
  const result = provenance(steps, "B2");
  assert.equal(result.predecessors?.[0]?.revision, "k=4");
  assert.notEqual(result.predecessors?.[0]?.revision, workingCopy.A);
  assert.notEqual(result.execution?.executionId, "B1");
  assert.deepEqual(provenance(steps, "B3"), { status: "unknown" });
});
