// @story US-064
import test, { type TestContext } from "node:test";
import { paperAssets } from "../apps/server/src/paperAssets.ts";
import { snapshotEvidence } from "../apps/server/src/paper.ts";
import assert from "node:assert/strict";
import { Project } from "../packages/storage/src/index.ts";
import { dataRpc, sampleCalibration, rerunCalibration, moveSnapshot } from "../apps/server/src/data.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-test-"));
  const root = path.join(dir, "project");
  const p = new Project(root);
  t.after(() => {
    p.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const call = (name: string, args: any = {}) => dataRpc(p, name, args, undefined, true);
  async function load(file: string, extra = {}) {
    const token = await call("dataset.import.begin", { file });
    const options = { format: "csv" };
    const { columns } = await call("dataset.import.preview", { ...token, options });
    return await call("dataset.import.commit", { ...token, columns, options, ...extra });
  }
  return { call, dir, p, root, load };
}
test("CAL1 weighted SciPy, QR, repeat, version invalidation", async t => {
  const { call, p, load, dir } = fixture(t);
  await sampleCalibration(p);
  const source = (await call("dataset.list"))[0];
  const spec = { source, x: "V", y: "K", sigma: "sigma", model: "quadratic", block: true };
  const assets = paperAssets(
    p,
    ["observations", "fit"].map(artifactId => snapshotEvidence(p, { attemptId: "CAL1", artifactId }).binding),
    false,
  );
  assert.match(assets, /6\/101 rows/);
  assert.match(assets, /\\line\(1,0\)\{2\}/);
  const a: any = p.results.get("CAL1")!.metadata!.report;
  const b = (await call("science.calibration.run", spec)).report;
  assert.equal(a.n, 101);
  for (const [i, row] of a.covariance.entries())
    for (const [j, value] of row.entries())
      assert.ok(Math.abs(b.covariance[i][j] - value) <= 1e-12 + 1e-6 * Math.abs(value));

  a.parameters.forEach((v: any, i: any) => assert.ok(Math.abs(v - b.parameters[i]) < 1e-10 + 1e-7 * Math.abs(v)));
  assert.ok((await rerunCalibration(p, "CAL1", "verify")).passed);
  const file = path.join(dir, "changed.csv");
  fs.writeFileSync(file, "x,y\n1,2\n2,4\n");
  await load(file, { datasetId: source.datasetId, expectedRevision: 1 });
  assert.equal(p.summary().attempts[0].freshness, "stale");
  assert.ok(p.verify().ok);
});
test("a sample whose calibration was cut short gets another one, and only one", async t => {
  const { p, call } = fixture(t);
  const stop = p.onCommit(e => {
    if (e.type === "RunRequested")
      void call("data.operation.get").then(({ id }) => call("data.operation.cancel", { id }));
  });
  await assert.rejects(sampleCalibration(p), /Cancelled by client request/);
  stop();
  await sampleCalibration(p);
  const { length } = p.events;
  await sampleCalibration(p);
  assert.equal(p.events.length, length);
  assert.deepEqual(
    p.summary().attempts.map(a => [a.id, a.execution]),
    [
      ["CAL1", "cancelled"],
      ["CAL1-2", "complete"],
    ],
  );
});
test("four block models agree with known parameters", async t => {
  const { call, load, dir } = fixture(t);
  const file = path.join(dir, "measure.csv");
  fs.writeFileSync(
    file,
    "x,l,q,p,e\n" +
      Array.from({ length: 60 }, (_, i) => {
        const x = 1 + i / 80;
        return [x, 2 * x + 1, 2 * x * x + x + 1, 2 * x ** 0.5, 2 * Math.exp(0.25 * x)].join(",");
      }).join("\n"),
  );
  const source = await load(file);
  for (const [i, model] of ["linear", "quadratic", "power", "exponential"].entries()) {
    const b = await call("science.calibration.run", {
      source,
      x: "c0",
      y: "c" + (i + 1),
      model,
      block: true,
    });
    assert.ok(Math.abs(b.report.parameters[0] - 2) < 1e-7);
    assert.equal(b.report.chi2, null);
  }
});
