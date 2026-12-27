import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import { Project } from "../packages/storage/src/index.ts";
import { dataRpc, moveSnapshot, rerunCalibration } from "../apps/server/src/data.ts";

for (const size of process.argv.slice(2).map(Number)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-table-"));
  const root = path.join(dir, "project"),
    file = path.join(dir, "input.csv");
  let p = new Project(root);
  let start = performance.now();
  function mark(name: string) {
    console.log(size, name, Math.round(performance.now() - start), process.memoryUsage().rss);
    start = performance.now();
  }
  try {
    const count = size * 1048576;
    let fd = fs.openSync(file, "wx");
    try {
      let seed = 6303;
      for (let i = 0; i < count; i += 1024) {
        let chunk = "";
        for (let j = i; j < i + 1024; j++) {
          seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
          const x = j / 1048576;
          chunk +=
            [x, 1 + 2 * x + (seed / 4294967296) * 0.001, 0.001, "sensor-" + j + "-"].join(",").padEnd(1023, "X") + "\n";
        }
        fs.writeSync(fd, chunk);
      }
    } finally {
      fs.closeSync(fd);
    }
    assert.equal(fs.statSync(file).size, size * 1024 ** 3);
    mark("generate");
    const call = (m: string, a: any) => dataRpc(p, m, a, undefined, true);
    const token = await call("dataset.import.begin", { file });
    const dataset = await call("dataset.import.commit", {
      ...token,
      options: { format: "csv", header: false },
      columns: ["x", "y", "sigma", "note"].map(id => ({
        id,
        label: id,
        type: id === "note" ? "string" : "number",
        nullable: false,
      })),
    });
    assert.equal(dataset.rowCount, count);
    mark("index");
    const source = { datasetId: dataset.datasetId, digest: dataset.digest, revision: 1 };
    await call("dataset.verify", { source });
    mark("verify");
    p.close();
    p = new Project(root);
    const q = { source, x: "x", y: "y", sigma: "sigma", model: "linear", columns: ["x", "y"] };
    assert.equal((await call("table.query", q)).rows.length, 200);
    mark("reopen");
    await call("table.query", {
      ...q,
      filters: [{ id: "x", op: ">", value: 0.1 }],
      sort: [{ id: "y", desc: true }],
    });
    mark("filter-sort");
    assert.equal((await call("table.statistics", q)).x.n, count);
    mark("statistics");
    const plot = await call("plot.query", q);
    assert.equal(plot.total, count);
    mark("plot");
    const result = await call("science.calibration.run", q);
    assert.equal(result.report.n, count);
    assert.ok(Math.abs(result.report.parameters[0] - 2) < 1e-4);
    mark("fit");
    assert.ok((await rerunCalibration(p, result.attemptId, "repeat")).passed);
    mark("repeat");
    const fig = p.results.get(result.attemptId)!.artifacts.find(a => a.kind === "figure")!;
    fs.writeFileSync(path.join(dir, "result.svg"), p.bytes(fig.digest));
    await call("data.export", { ...q, dest: path.join(dir, "out.csv") });
    mark("csv");
    await moveSnapshot(p.dir, path.join(dir, "snapshot"), p);
    mark("export-dir");
    await moveSnapshot(path.join(dir, "snapshot"), path.join(dir, "copy"));
    mark("import-dir");
    const restored = new Project(path.join(dir, "copy"));
    try {
      assert.equal(restored.verify().sequence, p.verify().sequence);
      const h = source.digest;
      fs.appendFileSync(path.join(restored.dir, "objects", "sha256", h.slice(0, 2), h), "!");
      assert.throws(() => restored.verify());
    } finally {
      restored.close();
    }
    mark("corruption");
    const op = call("table.statistics", q);
    await new Promise(r => setTimeout(r, 100));
    await call("data.operation.cancel", { id: (await call("data.operation.get", {})).id });
    await assert.rejects(op);
    mark("cancel");
    console.log("PASS", size);
  } finally {
    p.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
