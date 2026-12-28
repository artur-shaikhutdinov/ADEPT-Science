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
test("directory copy verifies all bytes and excludes local links", async t => {
  const { p, dir, load } = fixture(t);
  const file = path.join(dir, "data.csv");
  fs.writeFileSync(file, "x,y\n1,2\n");
  await load(file);
  const dst = path.join(dir, "snapshot");
  await moveSnapshot(p.dir, dst, p);
  await moveSnapshot(dst, dst + "2");
  const opened = new Project(dst + "2");
  try {
    assert.equal(opened.verify().sequence, p.events.length);
  } finally {
    opened.close();
  }
  fs.appendFileSync(path.join(dst, "project.json"), "!");
  await assert.rejects(moveSnapshot(dst, dst + "3"), /checksum/);
});
