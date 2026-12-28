// @story US-061, US-084
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project } from "../packages/storage/src/index.ts";
import { dataRpc, compareTables } from "../apps/server/src/data.ts";

async function pair(t: TestContext, left: string[], right: string[], units: (string | undefined)[] = ["m", "m"]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-time-"));
  const ps = [new Project(path.join(dir, "a")), new Project(path.join(dir, "b"))];
  t.after(() => {
    ps.forEach(p => p.close());
    fs.rmSync(dir, { force: true, recursive: true, maxRetries: 5 });
  });
  const refs: any[] = [];
  for (const [i, rows] of [left, right].entries()) {
    const file = path.join(dir, i + ".csv");
    fs.writeFileSync(file, "id,t,x\n" + rows.join("\n") + "\n");
    const { token } = await dataRpc(ps[i], "dataset.import.begin", { file }, "start", true);
    refs.push(
      await dataRpc(
        ps[i],
        "dataset.import.commit",
        {
          token,
          options: { format: "csv" },
          columns: ["id", "t", "x"].map(id => ({
            id,
            label: id,
            type: id === "id" ? "string" : "number",
            nullable: false,
            ...(id === "id" ? {} : { unit: id === "t" ? "s" : units[i] }),
          })),
        },
        "upload",
        true,
      ),
    );
  }
  return async (query: any) => {
    const report = await compareTables(ps[0], ps, "comparison.prepare", {
      refs,
      query,
    });
    await compareTables(ps[0], [], "comparison.release", {
      token: report.token,
    });
    return report;
  };
}
test("D: composite identity, permutations, conversion and declared tolerance", async t => {
  const run = await pair(t, ["a,1,1", "a,2,2", "b,3,0"], ["a,2,200", "a,1,101", "c,3,0"], ["m", "cm"]);
  const { counts } = await run({
    keys: [
      ["id", "id"],
      ["t", "t"],
    ],
    atol: 0.02,
  });
  assert.equal(counts.withinTolerance, 1);
  assert.equal(counts.matched, 2);
  assert.equal(counts.removed, 1);
  assert.equal(counts.added, 1);
  const dup = await run({ keys: [["id", "id"]] });
  assert.equal(dup.counts.conflictA, 2);
});
test("D: numeric timestamps require declared units before pairing", async t => {
  const run = await pair(t, ["a,1,1"], ["a,1,1"], [undefined, undefined]);
  await assert.rejects(run({ time: ["x", "x"], seconds: 0.1 }), /requires a time unit/);
});
test("D: timestamp ties stay unresolved until explicitly paired", async t => {
  const run = await pair(t, ["a,1,1"], ["a,0.9,1", "a,1.1,2"]);
  const q = { time: ["t", "t"], seconds: 0.1 };
  assert.equal((await run(q)).counts.conflictA, 1);
  assert.equal((await run({ ...q, manual: { "1": 2 } })).counts.matched, 1);
  await assert.rejects(run({ ...q, manual: { "1": 4 } }));
});
test("D: distinguish unique mutual neighbors from reusable observations", async t => {
  const run = await pair(t, ["a,1,1", "a,1.1,1"], ["a,1,1"]);
  const q = { time: ["t", "t"], seconds: 0.1 };
  assert.equal((await run(q)).counts.matched, 1);
  const { counts } = await run({ ...q, reuse: true });
  assert.equal(counts.matched, 2);
  assert.equal(counts.used, 1);
});

test("D: Markdown preserves provenance and renders table contents as text", async () => {
  const { comparisonMarkdown } = await import("../packages/contracts/src/comparison-report.ts");
  const doc = comparisonMarkdown(
    { refs: [{ digest: "abcdef" }], table: { counts: { matched: 1 }, first100: [{ a: "<img>|[x](y)" }] } },
    "ru",
  );
  assert.match(doc, /Первые 100 различий/);
  assert.match(doc, /abcdef/);
  assert.match(doc, /&lt;img&gt;&#124;&#91;x/);
});
