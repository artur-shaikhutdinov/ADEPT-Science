import test, { type TestContext } from "node:test";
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
test("BOM, multiline quoted fields, stable order and exact statistics [US-050][US-052]", async t => {
  const { call, load, dir } = fixture(t);
  const file = path.join(dir, "table.csv");
  fs.writeFileSync(file, '\ufeffx,label\r\n3,"a,\nb"\r\n1,c\r\n2,d\r\n');
  const source = await load(file);
  const { c0: s } = await call("table.statistics", { source });
  assert.equal(s.mean, 2);
  assert.equal(s.s, 1);
  assert.equal(s.median, 2);
  assert.equal((await call("table.query", { source, sort: [{ id: "c0" }] })).rows[2][2], "a,\nb");
});
