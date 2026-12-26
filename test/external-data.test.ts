// A dataset can stay in a file outside the project. The project only names that file, and it can come from somebody else: on
// Windows, only to look for `\\server\share\x` already contacts the server. So the host touches no file that the user has not
// linked with this host to this project.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataRpc, prepareComparison } from "../apps/server/src/data.ts";
import { setHostKey } from "../apps/server/src/dataLinks.ts";
import { HostServer } from "../apps/server/src/index.ts";
import { digest, failureOf } from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { watchFs } from "./fs-watch.ts";

const CSV = "x,y\n0,1\n1,3\n2,5\n3,7\n";
const OPTIONS = { format: "csv" };
const COLUMNS = ["x", "y"].map(id => ({ id, label: id, type: "number", unit: "1", nullable: false }));
/** No test may contact it: `watchFs` stops each call, and the name exists nowhere. */
const SERVER = "\\\\adept-test.invalid\\share\\data.csv";
const DIGEST = digest(Buffer.from(CSV));

type Ref = { datasetId: string; revision: number; digest: string };

function setup(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-external-"));
  const ends: (() => unknown)[] = [];
  t.after(async () => {
    for (const end of ends.reverse()) await end();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const file = path.join(base, "data.csv");
  fs.writeFileSync(file, CSV);
  return {
    base,
    file,
    atEnd: (end: () => unknown) => void ends.push(end),
    open(name: string, key?: Buffer) {
      const project = new Project(path.join(base, name));
      ends.push(() => project.close());
      if (key) setHostKey(project, key);
      return project;
    },
  };
}

/** What the import window does with a local file. */
async function link(project: Project, file: string): Promise<Ref> {
  const { token } = await dataRpc(project, "dataset.import.begin", { file }, undefined, true);
  const params = { token, columns: COLUMNS, options: OPTIONS, packaged: false, datasetId: "d" };
  const { datasetId, revision, digest } = await dataRpc(project, "dataset.import.commit", params, undefined, true);
  return { datasetId, revision, digest };
}

const place = (project: { dir: string }) => path.join(project.dir, `external-${DIGEST}.local`);
const verify = (project: Project, source: Ref) => dataRpc(project, "dataset.verify", { source });
const refused = async (work: Promise<unknown>) => {
  const { code, message } = await work.then(() => assert.fail("The data was read"), failureOf);
  return [code, message];
};
const MISSING = ["EXTERNAL_DATA_MISSING", "Relink dataset"];

test("a path that only the project names is not touched by any method", async t => {
  const { base, file, open } = setup(t);
  const key = Buffer.alloc(32, 1);
  const project = open("p", key);
  const source = await link(project, file);
  const own = JSON.parse(fs.readFileSync(place(project), "utf8"));

  // Real proofs, but for something else.
  const other = open("other", key);
  await link(other, file);
  const stranger = open("stranger", Buffer.alloc(32, 2));
  await link(stranger, file);
  const proofOf = (p: Project) => JSON.parse(fs.readFileSync(place(p), "utf8")).proof;
  const saved: Record<string, string> = {
    "a path alone, as an older host has written it": SERVER,
    "no proof": JSON.stringify({ file: SERVER }),
    "the proof of another file": JSON.stringify({ ...own, file: SERVER }),
    "the proof of another project": JSON.stringify({ file: SERVER, proof: proofOf(other) }),
    "the proof of another host": JSON.stringify({ file: SERVER, proof: proofOf(stranger) }),
    "no path": JSON.stringify({ file: 1, proof: own.proof }),
    "no object": "null",
    nothing: "",
  };
  const { calls } = watchFs(t, name => name.includes("adept-test.invalid"));
  const query = { source, x: "x", y: "y", ys: ["y"], model: "linear", at: [0, 0], pickY: "y" };
  const methods: [string, object][] = [
    ["dataset.verify", {}],
    ["table.query", { offset: 0 }],
    ["table.statistics", {}],
    ["plot.query", {}],
    ["plot.nearest", {}],
    ["calibration.preview", {}],
    ["science.calibration.run", {}],
    ["data.export", { dest: path.join(base, "copy.csv") }],
    ["data.export", { dest: path.join(base, "copy.csv"), rawBytes: true }],
  ];
  for (const [what, text] of Object.entries(saved)) {
    fs.writeFileSync(place(project), text);
    for (const [method, params] of methods) {
      const answer = await refused(dataRpc(project, method, { ...query, ...params }, undefined, true));
      assert.deepEqual(answer, MISSING, `${what}: ${method}`);
    }
    const compared = prepareComparison(project, [project, project], { refs: [source, source], query: {} });
    assert.deepEqual(await refused(compared), MISSING, `${what}: comparison`);
  }
  assert.deepEqual(calls, []);
  assert.ok(!fs.existsSync(path.join(base, "copy.csv")));

  // The link of the user still counts, so it was the proof that was missing above.
  fs.writeFileSync(place(project), JSON.stringify(own));
  assert.deepEqual(await verify(project, source), { ok: true });
});

test("the proof of one dataset does not link another one, nor the same one in a copy of the project", async t => {
  const { base, file, open } = setup(t);
  const key = Buffer.alloc(32, 1);
  const project = open("p", key);
  const source = await link(project, file);
  const second = path.join(base, "second.csv");
  fs.writeFileSync(second, CSV + "4,9\n");
  const { token } = await dataRpc(project, "dataset.import.begin", { file: second }, undefined, true);
  const params = { token, columns: COLUMNS, options: OPTIONS, packaged: false, datasetId: "e" };
  const e = await dataRpc(project, "dataset.import.commit", params, undefined, true);
  fs.copyFileSync(path.join(project.dir, `external-${e.digest}.local`), place(project));
  assert.deepEqual(await refused(verify(project, source)), MISSING);

  await dataRpc(project, "dataset.relink", { source, file }, undefined, true);
  const copy = path.join(base, "copy");
  // The databases are locked, and the copy makes its own.
  fs.cpSync(project.root, copy, { recursive: true, filter: name => !/\.sqlite(-\w+)?$/.test(name) });
  const copied = open("copy", key);
  assert.equal(copied.projectId, project.projectId);
  assert.deepEqual(await refused(verify(copied, source)), MISSING);
  await dataRpc(copied, "dataset.relink", { source, file }, undefined, true);
  for (const p of [copied, project]) assert.deepEqual(await verify(p, source), { ok: true });
});

test("the record of a link is not read or written through a link", async t => {
  const { base, file, open } = setup(t);
  const project = open("p");
  const source = await link(project, file);
  const outside = path.join(base, "outside");
  fs.mkdirSync(outside);
  fs.rmSync(place(project));
  // Put here after the project was opened, or the open would have refused it.
  fs.symlinkSync(outside, place(project), "junction");
  const { calls, stop } = watchFs(t, name => path.resolve(name).startsWith(outside));
  const read = t.mock.method(fs, "readFileSync", fs.readFileSync);
  assert.deepEqual(await refused(verify(project, source)), MISSING);
  assert.ok(!read.mock.calls.some(call => call.arguments[0] === place(project)));
  read.mock.restore();
  stop();
  assert.deepEqual(calls, []);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("the user links the file again: with Relink, or by the same import", async t => {
  const { file, open } = setup(t);
  const project = open("p");
  const source = await link(project, file);
  const events = project.events.length;
  const byOlderHost = () => fs.writeFileSync(place(project), file);

  byOlderHost();
  assert.deepEqual(await refused(verify(project, source)), MISSING);
  // Only the local client can name a file.
  await assert.rejects(dataRpc(project, "dataset.relink", { source, file }), /Cannot relink/);
  assert.deepEqual(await refused(verify(project, source)), MISSING);
  assert.equal(await dataRpc(project, "dataset.relink", { source, file }, undefined, true), true);
  assert.deepEqual(await verify(project, source), { ok: true });

  byOlderHost();
  assert.deepEqual(await link(project, file), source);
  assert.deepEqual(await verify(project, source), { ok: true });
  assert.equal(project.events.length, events, "the journal does not change");
});

test("a link lasts for the next host of the same folder, and for no other host", async t => {
  const { base, file, atEnd } = setup(t);
  const root = path.join(base, "p");
  const host = (name: string) => {
    const server = new HostServer(path.join(base, name));
    atEnd(() => server.close());
    return server;
  };
  const first = host("host");
  const source = await link(first.openProject(root).project, file);
  await first.close();

  const next = host("host");
  assert.deepEqual(await verify(next.openProject(root).project, source), { ok: true });
  await next.close();

  const { project } = host("other-host").openProject(root);
  assert.deepEqual(await refused(verify(project, source)), MISSING);
});
