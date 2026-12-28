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
test("external datasets must be re-linked by hash and WS cannot choose a path [US-050][US-051]", async t => {
  const { p, call, load, dir } = fixture(t);
  const file = path.join(dir, "measures.csv");
  fs.writeFileSync(file, "x,y\n1,2\n");
  await assert.rejects(dataRpc(p, "dataset.import.begin", { file }), /Local/);
  const source = await load(file, { packaged: false });
  fs.renameSync(file, file + "2");
  await assert.rejects(call("dataset.verify", { source }), /Relink/);
  await call("dataset.relink", { source, file: file + "2" });
  assert.ok((await call("dataset.verify", { source })).ok);
});
