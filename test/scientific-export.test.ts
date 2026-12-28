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
test("safe CSV preserves negative numbers and escapes formulas [US-050][US-122]", async t => {
  const { dir, load, call } = fixture(t);
  const file = path.join(dir, "raw.csv"),
    dest = file + "-safe";
  fs.writeFileSync(file, "x,name\n-3,=A1\n");
  const source = await load(file);
  await call("data.export", { source, dest });
  assert.match(fs.readFileSync(dest, "utf8"), /-3,'=A1/);
  assert.ok(fs.existsSync(dest + ".provenance.json"));
});
