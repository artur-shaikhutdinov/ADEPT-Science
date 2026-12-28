import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Project } from "../packages/storage/src/index.ts";
import { dataRpc, recoverDataStaging } from "../apps/server/src/data.ts";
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

test("selection CSV follows visible order and selected columns", async t => {
  const { dir, call, load } = fixture(t);
  const file = path.join(dir, "data.csv"),
    dest = file + ".out";
  fs.writeFileSync(file, "x,y\n5,50\n2,20\n1,10\n3,30\n");
  const source = await load(file);
  await call("data.export", { source, sort: [{ id: "c0" }], rowRange: [1, 2], columns: ["c1"], dest });
  assert.deepEqual(fs.readFileSync(dest, "utf8").trim().split(/\r?\n/).slice(1), ["20", "30"]);
});
test("cancel import and calibration, round-trip block references and reject damage", async t => {
  const { dir, call, load, p } = fixture(t);
  const file = path.join(dir, "data.csv");
  fs.writeFileSync(
    file,
    "x,y\n" +
      Array.from({ length: 70000 }, (_, i) => [i / 70000, 1 + i / 35000 + Math.sin(i) * 0.001].join(",")).join("\n"),
  );
  const token = await call("dataset.import.begin", { file });
  const options = { format: "csv" };
  const { columns } = await call("dataset.import.preview", { ...token, options });
  const cancel = async (op: Promise<any>) => {
    const rejected = assert.rejects(op);
    const { id, state } = await call("data.operation.get");
    assert.equal(state, "running");
    await call("data.operation.cancel", { id });
    await rejected;
    assert.equal((await call("data.operation.get")).state, "cancelled");
  };
  await cancel(call("dataset.import.commit", { ...token, columns, options }));
  assert.deepEqual(await call("dataset.list"), []);
  const source = await load(file);
  const q = { source, x: "c0", y: "c1", model: "linear" };
  await cancel(call("science.calibration.run", q));
  assert.equal(p.results.size, 0);
  const { attemptId } = await call("science.calibration.run", q);
  const art: any = p.results.get(attemptId)!.artifacts.find(a => a.artifactId === "observations");
  assert.ok(art.blocks.length > 1);
  assert.equal(
    art.blocks.reduce((n: any, b: any) => n + b.rows, 0),
    70000,
  );
  const ref = { attemptId, artifactId: art.artifactId, digest: art.digest };
  const dest = file + ".raw";
  await call("data.export", { source: ref, rawBytes: true, dest });
  assert.equal(fs.readFileSync(dest, "utf8").trim().split("\n").length, 70001);
  assert.equal((await call("table.query", { source: ref, offset: 69999 })).rows[0][0], 70000);
  p.verify();
  const digest = art.blocks[1].digest;
  fs.appendFileSync(path.join(p.dir, "objects", "sha256", digest.slice(0, 2), digest), "!");
  assert.throws(() => p.verify());
});

test("interrupted browser upload leaves no dataset after restart", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-upload-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  let project = new Project(dir);
  try {
    const { token } = await dataRpc(project, "dataset.import.begin", {});
    await dataRpc(project, "dataset.import.append", {
      token,
      offset: 0,
      data: Buffer.from("X,Y\n2,").toString("base64"),
    });
    const file = path.join(project.dir, token + ".upload");
    assert.ok(fs.existsSync(file));
    project.close();
    project = new Project(dir);
    recoverDataStaging(project);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(await dataRpc(project, "dataset.list", {}), []);
  } finally {
    project.close();
  }
});
test("spatial sample preserves separated gaps and nearest chooses by both coordinates", async t => {
  const { dir, call, load } = fixture(t);
  const file = path.join(dir, "series.csv");
  fs.writeFileSync(
    file,
    "x,y\n" + Array.from({ length: 11000 }, (_, i) => [i % 50, i === 1 || i === 4 ? "" : i].join(",")).join("\n"),
  );
  const source = await load(file);
  const q = { source, x: "c0", y: "c1", original: true };
  const { rows } = await call("plot.query", q);
  assert.deepEqual(
    rows.filter((r: any) => r[2] == null).map((r: any) => r[0]),
    [2, 5],
  );
  const nearest = await call("plot.nearest", { ...q, at: 3, nearY: 10003, spanX: 50, spanY: 11000 });
  assert.equal(nearest[0], 10004);
});
