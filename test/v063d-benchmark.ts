import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { Project } from "../packages/storage/src/index.ts";
import { compareTables, dataRpc } from "../apps/server/src/data.ts";

const timing = process.argv.includes("--time");
const n = Number(process.argv.slice(2).find(arg => arg !== "--time") ?? 10000);
assert(Number.isSafeInteger(n) && n > 0 && n <= 5242880);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-d-"));
const projects = [
  new Project(path.join(root, "a")),
  new Project(path.join(root, "b")),
];
const start = Date.now();
try {
  const refs = [];
  for (const [i, p] of projects.entries()) {
    const file = path.join(root, i + ".csv");
    const fd = fs.openSync(file, "wx");
    try {
      fs.writeSync(fd, "id,y,pad\n");
      for (let k = 0; k < n; k += 256) {
        let data = "";
        for (let j = k; j < Math.min(k + 256, n); j++)
          data +=
            (j + "," + (j + (j % 10 === 0 ? i : 0)) + ",").padEnd(1023, "x") +
            "\n";
        fs.writeSync(fd, data);
      }
    } finally {
      fs.closeSync(fd);
    }
    const { token } = await dataRpc(
      p,
      "dataset.import.begin",
      { file },
      "open",
      true,
    );
    const d = await dataRpc(
      p,
      "dataset.import.commit",
      {
        token,
        options: { format: "csv" },
        columns: ["id", "y", "pad"].map((id) => ({
          id,
          label: id,
          ...(timing && id === "id" ? { unit: "s" } : {}),
          type: id === "pad" ? "string" : "integer",
          nullable: false,
        })),
      },
      "commit",
      true,
    );
    assert.equal(d.rowCount, n);
    refs.push(d);
    console.log("index", i, fs.statSync(file).size, Date.now() - start);
  }
  const o = projects[0],
    before = Date.now();
  const query = timing ? { time: ["id", "id"], seconds: 0.1 } : { keys: [["id", "id"]] };
  const result = await compareTables(o, projects, "comparison.prepare", {
    refs,
    query,
  });
  console.log(result.counts, "ms", Date.now() - before);
  assert.equal(result.counts.matched, n);
  assert.equal(result.counts.changed, Math.ceil(n / 10));
  const dest = path.join(root, "out.csv");
  await compareTables(
    o,
    [],
    "comparison.export",
    { token: result.token, dest },
    true,
  );
  console.log("csv", fs.statSync(dest).size, "elapsed", Date.now() - start);
} finally {
  projects.forEach((p) => p.close());
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
