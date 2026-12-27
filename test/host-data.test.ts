// The tables and plots of a project (R3, #63): `dataset.*`, `table.*`, `plot.*`, `data.*`, `science.calibration.run` and
// `calibration.preview`. Which client may name a path of the computer, what an unknown name answers, which request ID gets into the journal, and that a refused request leaves nothing behind. What the methods calculate is in
// scientific-*.test.ts, calibration-workflow.test.ts and v063c1-corrections.test.ts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { dataRpc } from "../apps/server/src/data.ts";
import { exportErrorText } from "../apps/web/src/lib/exportError.ts";
import { digest } from "../packages/contracts/src/index.ts";
import { ScienceWorkerClient } from "../packages/science/src/index.ts";
import type { Project } from "../packages/storage/src/index.ts";
import { dataHost, quantity, seedDataset, seedResult } from "./data-fixture.ts";

const XY = [
  { id: "x", unit: "s" },
  { id: "y", unit: "m" },
];
const CSV = "x,y\n1,2\n2,4\n3,6\n4,8\n";
const closed = { projectId: "closed" };

test("an unknown name is refused before anything is done, also one that starts or ends like a known one", async t => {
  let source = {};
  const { ipc, ws, base, written } = await dataHost(t, project => {
    source = seedDataset(project, "d", XY, CSV);
  });
  const file = path.join(base, "data.csv");
  fs.writeFileSync(file, CSV);
  const { token } = await ws.call("dataset.import.begin", {});
  const before = written();
  for (const { name, call, refused } of [ipc, ws]) {
    for (const method of [
      "dataset.nope",
      "table.nope",
      "plot.nope",
      "data.nope",
      "dataset.",
      "data.",
      "dataset.import.nope",
      "dataset.import.rebegin",
      "dataset.import.recommit",
      "dataset.import.uncancel",
      "data.operation.nope",
      "data.operation.uncancel",
      "dataset",
      "datasets.list",
      "Dataset.list",
      "my.dataset.list",
      "calibration.nope",
      "calibration.preview.more",
      "science.calibration.nope",
      "science.calibration.run.more",
      "my.science.calibration.run",
      "graph.compare.v3",
      "comparison.snapshot.nope",
    ])
      for (const meta of [{}, closed])
        assert.deepEqual(
          await refused(method, { source, token, file }, meta),
          ["INVALID_REQUEST", `Unsupported host method: ${method}`],
          name,
        );
    assert.deepEqual(await call("data.operation.get"), { state: "idle" }, "no operation was started");
  }
  assert.deepEqual(written(), before);
  assert.equal(await ws.call("dataset.import.cancel", { token }), true, "the import is still there");
});

test("only the local client may name a path of this computer, and the project is looked for before that", async t => {
  let packaged = {};
  let external = {};
  const { ipc, ws, base, written } = await dataHost(t, project => {
    packaged = seedDataset(project, "in", XY, CSV);
    external = seedDataset(project, "out", XY, CSV + "5,10\n", true);
  });
  const file = path.join(base, "data.csv");
  const dest = path.join(base, "copy.csv");
  fs.writeFileSync(file, CSV + "5,10\n");
  // Only `file` makes an import local, so that is a matter of its params. The others are local as a whole.
  const rows: [method: string, params: object, code: string, message: string][] = [
    ["dataset.import.begin", { file }, "INVALID_REQUEST", "Local only"],
    ["dataset.relink", { source: external, file }, "UNAUTHORIZED", "Cannot relink: local only"],
    ["data.export", { source: packaged, dest, rawBytes: true }, "UNAUTHORIZED", "Local output required"],
    ["data.export", { source: packaged, dest }, "UNAUTHORIZED", "Local output required"],
  ];
  const before = written();
  for (const [method, params, code, message] of rows) {
    assert.deepEqual(await ws.refused(method, params), [code, message], method);
    assert.equal((await ipc.refused(method, params, closed))[0], "PROJECT_NOT_OPEN");
    const first = code === "UNAUTHORIZED" ? code : "PROJECT_NOT_OPEN";
    assert.equal((await ws.refused(method, params, closed))[0], first);
    // A client cannot say about itself that it is local.
    const claim = { ...params, local: true, transport: "ipc" };
    assert.deepEqual(await ws.refused(method, claim), [code, message], method);
  }
  assert.deepEqual(written(), before);
  assert.equal(fs.existsSync(dest), false);

  assert.deepEqual(await ipc.refused("dataset.verify", { source: external }), [
    "EXTERNAL_DATA_MISSING",
    "Relink dataset",
  ]);
  assert.equal(await ipc.call("dataset.relink", { source: external, file }), true);
  for (const { call } of [ipc, ws]) assert.deepEqual(await call("dataset.verify", { source: external }), { ok: true });
  await ipc.call("data.export", { source: packaged, dest, rawBytes: true });
  assert.equal(fs.readFileSync(dest, "utf8"), CSV);
  // The import of a local file goes on over WebSocket: only its start names the path.
  const { token } = await ipc.call("dataset.import.begin", { file });
  assert.equal((await ws.call("dataset.import.preview", { token, options: { format: "csv" } })).columns.length, 2);
  assert.equal(await ws.call("dataset.import.cancel", { token }), true);
  assert.ok(fs.existsSync(file), "the file of the user stays");
});

test("dataset.*, table.describe, data.operation.*: the answers, and where the project may be named", async t => {
  const { ipc, ws, project, projectId, root, send } = await dataHost(t, p => {
    seedDataset(p, "a", XY, CSV);
    seedDataset(p, "a", XY, CSV + "5,10\n");
    seedDataset(p, "b", XY, "x,y\n0,0\n");
  });
  const [a1, a2, b] = project.events.map(e => e.data.data as object);
  const source = a1;
  for (const { name, call, refused } of [ipc, ws]) {
    assert.deepEqual(await call("dataset.list"), [a2, b], name);
    assert.deepEqual(await call("dataset.history", { datasetId: "a" }), [a1, a2], name);
    assert.deepEqual(await call("dataset.get", { source }), a1, name);
    assert.deepEqual(await call("table.describe", { source }), a1, name);
    assert.deepEqual(await refused("dataset.get", { source: { ...source, revision: 3 } }), [
      "INVALID_REQUEST",
      "Unknown dataset revision",
    ]);
  }
  assert.deepEqual(await ws.call("data.operation.get"), { state: "idle" });
  assert.deepEqual(await ipc.call("data.operation.cancel", { token: "none" }), { state: "idle" });
  assert.deepEqual(await ws.call("dataset.verify", { source }), { ok: true });
  const done = await ws.call("data.operation.get");
  assert.deepEqual(done, { id: done.id, state: "done", rows: 0 });
  assert.deepEqual(await ipc.call("data.operation.cancel", { id: done.id }), done, "what has ended is not cancelled");

  assert.deepEqual(await send("dataset.list", { projectId }), [a2, b], "in the params");
  assert.deepEqual(
    await send("dataset.list", { projectId: "closed" }, { projectId: root }),
    [a2, b],
    "meta comes first",
  );
});

test("an upload over WebSocket: the request ID gets into the journal, and a repeat adds nothing", async t => {
  const { ipc, ws, project, written, journal } = await dataHost(t);
  const options = { format: "csv" };
  const upload = async (text: string, offset = 0) => {
    const { token } = await ws.call("dataset.import.begin");
    const data = Buffer.from(text).toString("base64");
    if (offset)
      assert.deepEqual(await ws.refused("dataset.import.append", { token, offset, data }), [
        "INVALID_REQUEST",
        "Offset",
      ]);
    assert.equal(await ws.call("dataset.import.append", { token, offset: 0, data }), true);
    const { columns } = await ws.call("dataset.import.preview", { token, options });
    return { token, columns, options, datasetId: "u" };
  };
  const first = await upload(CSV, 7);
  assert.deepEqual(await ipc.refused("dataset.import.commit", { ...first, packaged: false }), [
    "INVALID_REQUEST",
    "External source requires local input",
  ]);
  const dataset = await ws.call("dataset.import.commit", { ...first, requestId: "in-params" }, { requestId: "import" });
  assert.equal(dataset.rowCount, 4);
  const [event, ...more] = journal();
  assert.deepEqual([event.type, event.requestId, more.length], ["DatasetRegistered", "import", 0]);

  const committed = written();
  assert.deepEqual(await ws.call("dataset.import.commit", await upload(CSV), { requestId: "import" }), dataset);
  assert.deepEqual(written(), committed, "a repeat with the same content adds nothing");
  const other = await upload("x,y\n7,7\n");
  assert.deepEqual(await ws.refused("dataset.import.commit", other, { requestId: "other" }), [
    "INVALID_REQUEST",
    "Revision conflict",
  ]);
  const conflict = await ws.refused(
    "dataset.import.commit",
    { ...other, expectedRevision: 1 },
    { requestId: "import" },
  );
  assert.equal(conflict[0], "REQUEST_ID_REUSED");
  assert.equal(project.events.length, 1);
  // The ID may be in the params, and without one the host makes its own.
  await ws.call("dataset.import.commit", { ...other, expectedRevision: 1, requestId: "in-params" });
  await ws.call("dataset.import.commit", { ...(await upload("x,y\n8,8\n")), datasetId: "v" });
  const [, second, third] = journal();
  assert.deepEqual([second.type, second.requestId], ["DatasetRevisionAdded", "in-params"]);
  assert.match(third.requestId, /^[0-9a-f-]{36}$/);

  const source = dataset;
  assert.deepEqual((await ws.call("table.query", { source, offset: 3 })).rows, [[4, 4, 8]]);
  assert.equal((await ipc.call("table.statistics", { source })).c1.mean, 5);
  assert.equal((await ws.call("plot.query", { source, x: "c0", y: "c1" })).total, 4);
  assert.deepEqual(await ipc.call("plot.nearest", { source, x: "c0", y: "c1", at: 2.1 }), [2, 2, 4]);
  assert.deepEqual(await ws.call("calibration.preview", { source, x: "c0", y: "c1", model: "linear" }), {
    total: 4,
    valid: 4,
    excluded: 0,
  });
});

test("dataset.import.append: a chunk that is no base64 is refused, and the upload goes on from where it was", async t => {
  const { ipc, ws, project } = await dataHost(t);
  const { token } = await ws.call("dataset.import.begin", {});
  const append = "dataset.import.append";
  const file = path.join(project.dir, token + ".upload");
  const chunk = (text: string) => Buffer.from(text).toString("base64");
  // "x,y\n1,2" has a rest of one byte, and the last text has the two characters that base64url writes in another way.
  const [head, tail, rest] = [chunk("x,y\n1,2"), chunk("\n"), chunk("3,>4,?\n")];
  assert.match(rest, /\+.*\//);
  await ws.call(append, { token, offset: 0, data: head });
  const bad: [label: string, data: string][] = [
    ["a text", "3,4\n"],
    ["one foreign character", rest.slice(0, 4) + "!" + rest.slice(4)],
    ["a line break", rest + "\n"],
    ["base64url", rest.replaceAll("+", "-").replaceAll("/", "_")],
    ["no padding", tail.replace(/=+$/, "")],
    ["cut off", rest.slice(0, -1)],
    ["bits that say nothing", "Ch=="],
    ["two parts in one", head + tail],
    ["a data URL", "data:text/csv;base64," + tail],
  ];
  for (const { name, refused } of [ipc, ws])
    for (const [label, data] of bad) {
      const answer = await refused(append, { token, offset: 7, data });
      assert.deepEqual(answer, ["INVALID_REQUEST", "data must be base64"], `${label} ${name}`);
      assert.equal(fs.readFileSync(file, "utf8"), "x,y\n1,2", label);
    }
  await ws.call(append, { token, offset: 7, data: tail });
  await ws.call(append, { token, offset: 8, data: "" });
  await ws.call(append, { token, offset: 8, data: rest });
  assert.equal(fs.readFileSync(file, "utf8"), "x,y\n1,2\n3,>4,?\n");
  assert.equal(await ws.call("dataset.import.cancel", { token }), true);
});

test("data.export: it writes the table and its provenance or neither, and never over a file of the user", async t => {
  let source = {};
  const { ipc, base, project } = await dataHost(t, p => {
    source = seedDataset(p, "d", XY, CSV);
  });
  const folder = path.join(base, "out");
  fs.mkdirSync(folder);
  const dest = path.join(folder, "rows.csv");
  const beside = dest + ".provenance.json";
  const files = () =>
    Object.fromEntries(fs.readdirSync(folder).map(name => [name, fs.readFileSync(path.join(folder, name), "utf8")]));
  const empty = () => {
    for (const name of fs.readdirSync(folder)) fs.rmSync(path.join(folder, name));
  };
  const inTheWay = (file: string) => ["INVALID_REQUEST", `File exists: ${path.basename(file)}`];
  // What the window shows for such an answer, which comes to it through Electron.
  const shown = ([, message]: string[]) =>
    exportErrorText(
      (key, params) => `${key} ${JSON.stringify(params)}`,
      new Error("Error invoking remote method 'desktop:dataset': Error: " + message),
    );

  for (const taken of [[beside], [dest], [dest, beside]]) {
    for (const file of taken) fs.writeFileSync(file, "of the user");
    const before = files();
    const answer = await ipc.refused("data.export", { source, dest });
    assert.deepEqual(files(), before, String(taken));
    assert.deepEqual(answer, inTheWay(taken[0]), String(taken));
    assert.equal(shown(answer), `data.exportFileExists {"file":"${path.basename(taken[0])}"}`);
    empty();
  }
  assert.match(shown(await ipc.refused("data.export", { source })), /Local output required$/);
  // The raw bytes have no provenance file, so one that is there does not matter.
  fs.writeFileSync(beside, "of the user");
  await ipc.call("data.export", { source, dest, rawBytes: true });
  assert.deepEqual(files(), { "rows.csv": CSV, "rows.csv.provenance.json": "of the user" });
  assert.deepEqual(await ipc.refused("data.export", { source, dest, rawBytes: true }), inTheWay(dest));
  empty();

  // A file that the user makes while the export works, just before the first file gets its name. The second time in a
  // folder without hard links, as on a USB stick with exFAT.
  const { link } = fs.promises;
  for (const links of [true, false]) {
    let made = "";
    const mock = t.mock.method(fs.promises, "link", async (from: string, to: string) => {
      if (made) fs.writeFileSync(made, "of the user");
      made = "";
      if (!links) throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
      return link(from, to);
    });
    for (const [file, params] of [
      [dest, {}],
      [beside, {}],
      [dest, { rawBytes: true }],
    ] as const) {
      made = file;
      const answer = await ipc.refused("data.export", { source, dest, ...params });
      assert.deepEqual(files(), { [path.basename(file)]: "of the user" });
      assert.deepEqual(answer, inTheWay(file));
      empty();
    }
    await ipc.call("data.export", { source, dest });
    assert.deepEqual(Object.keys(files()), ["rows.csv", "rows.csv.provenance.json"]);
    empty();
    mock.mock.restore();
  }

  assert.deepEqual(await ipc.call("data.export", { source, dest }), { rows: 4 });
  const { [path.basename(dest)]: rows, [path.basename(beside)]: provenance, ...others } = files();
  assert.deepEqual([rows.split("\r\n").slice(0, 2), others], [["x [s],y [m]", "1.0,2.0"], {}]);
  assert.deepEqual(JSON.parse(provenance), { source, sha: digest(rows), rows: 4, query: { source } });
  assert.equal(project.events.length, 1);
});

/**
 * A host with the dataset `d` to fit a line to; `calculated` counts how often a calibration has started Python.
 * `atStart` is called once, when the next one does, and may return another program to start.
 */
async function calibrationHost(t: TestContext) {
  let source = {};
  const host = await dataHost(t, p => {
    source = seedDataset(p, "d", XY, "x,y\n1,2.1\n2,3.9\n3,6.1\n4,8\n");
  });
  const python: { count: number; atStart?: (() => string | void) | undefined; child?: ChildProcess } = { count: 0 };
  const { spawn } = childProcess;
  const mock = t.mock.method(childProcess, "spawn", (program: string, args: string[], options: object) => {
    if (!args.some(arg => arg.endsWith("table_worker.py"))) return spawn(program, args, options);
    python.count++;
    const { atStart } = python;
    python.atStart = undefined;
    return (python.child = spawn(atStart?.() || program, args, options));
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const fit = { source, x: "x", y: "y", model: "linear", operationKey: "fit" };
  return { ...host, fit, python, calculated: () => python.count };
}
/** Calls `act` once, when the next run is in the journal and before its fit starts. */
function onRunRequested(project: Project, act: () => void) {
  const stop = project.onCommit(e => {
    if (e.type !== "RunRequested") return;
    stop();
    act();
  });
}
const cancel = (project: Project) => void dataRpc(project, "data.operation.cancel", { token: "fit" });
const execution = (project: Project) =>
  Object.fromEntries(project.summary().attempts.map(a => [a.id, [a.execution, a.freshness]]));
const RUN = "science.calibration.run";
const RERUN = "project.rerunVerify";
const reused = ["REQUEST_ID_REUSED", "The request ID belongs to another request"];
const taken = ["INVALID_REQUEST", "Attempt already exists"];

test("science.calibration.run: the request ID names the attempt and its events, and a repeat gets the first answer", async t => {
  const { ipc, ws, project, projectId, root, send, written, journal, fit, calculated } = await calibrationHost(t);
  const meta = { requestId: "calibrate-1" };
  const first = await ws.call(RUN, fit, meta);
  assert.equal(first.attemptId, "CAL-" + digest("calibrate-1").slice(0, 12));
  assert.equal(first.report.n, 4);
  assert.deepEqual(
    project.events.slice(1).map(e => [e.type, e.requestId]),
    [
      ["BindingTargetChanged", "calibrate-1/target"],
      ["RunRequested", "calibrate-1/run"],
      ["ResultCommitted", "calibrate-1"],
    ],
  );
  const verified = await ws.call(RERUN, { attemptId: first.attemptId }, { requestId: "verify-1" });
  assert.deepEqual([verified.passed, verified.verificationId], [true, "verify-1"]);
  assert.equal(calculated(), 2);

  const operation = await ws.call("data.operation.get");
  const repeats = async () => {
    const before = written();
    const count = calculated();
    for (const { name, call, refused } of [ipc, ws]) {
      assert.deepEqual(await call(RUN, fit, meta), first, name);
      const defaults = { sigma: "", filters: [], search: "", any: false, block: false, attemptId: first.attemptId };
      assert.deepEqual(await call(RUN, { ...fit, ...defaults }, meta), first, "a default is no change");
      assert.deepEqual(await call(RERUN, { attemptId: first.attemptId }, { requestId: "verify-1" }), verified, name);
      for (const [label, params] of [
        ["other columns", { x: "y", y: "x" }],
        ["another model", { model: "quadratic" }],
        ["weights", { sigma: "y" }],
        ["a filter", { filters: [{ id: "x", op: ">", value: 1 }] }],
        ["another attempt", { attemptId: "mine" }],
        ["another table", { source: { ...fit.source, revision: 2 } }],
        ["a rerun", { rerun: first.attemptId }],
      ] as const)
        assert.deepEqual(await refused(RUN, { ...fit, ...params }, meta), reused, `${label} ${name}`);
      for (const requestId of ["calibrate-1/run", "d/1", "verify-1"])
        assert.deepEqual(await refused(RUN, fit, { requestId }), reused, `the ID ${requestId} ${name}`);
      assert.deepEqual(await refused(RERUN, { attemptId: first.attemptId }, meta), reused, name);
      // Another request for the same attempt.
      assert.deepEqual(await refused(RUN, { ...fit, attemptId: first.attemptId }, { requestId: "other" }), taken, name);
      assert.deepEqual(await refused(RUN, fit, { requestId: 1 }), ["INVALID_REQUEST", "requestId must be a string"]);
    }
    assert.deepEqual(written(), before);
    assert.equal(calculated(), count, "nothing was calculated");
  };
  await repeats();
  const after = await ws.call("data.operation.get");
  assert.notEqual(after.id, operation.id, "the refused attempts");

  // A new revision of the dataset does not change what was done, and the journal knows it after a restart.
  seedDataset(project, "d", XY, "x,y\n1,2\n2,4\n3,6\n4,9\n");
  assert.deepEqual(await ws.refused(RUN, fit, { requestId: "late" }), [
    "INVALID_REQUEST",
    "Select current dataset revision",
  ]);
  const revision = { events: journal().length };
  await send("host.projects.close", { projectId });
  await send("host.projects.open", { root });
  for (const { call } of [ipc, ws]) {
    assert.deepEqual(await call(RUN, fit, meta), first);
    assert.deepEqual(await call(RERUN, { attemptId: first.attemptId }, { requestId: "verify-1" }), verified);
  }
  assert.equal(journal().length, revision.events);
  assert.equal(calculated(), 2);
});

test("science.calibration.run: the whole request ID names the attempt, and one that an older version named is found", async t => {
  const { ipc, ws, written, fit, calculated } = await calibrationHost(t);
  // What an older version left for a request without a name of its own.
  const older = await ipc.call(RUN, { ...fit, attemptId: "CAL-calibrat" }, { requestId: "calibrate-1" });
  const few = { ...fit, filters: [{ id: "x", op: ">", value: 2 }] };
  const before = written();
  for (const { name, call, refused } of [ipc, ws]) {
    assert.deepEqual(await call(RUN, fit, { requestId: "calibrate-1" }), older, name);
    assert.deepEqual(await refused(RUN, few, { requestId: "calibrate-1" }), reused, name);
    // Not the attempt of this request, but one that the client names itself.
    const named = { ...fit, attemptId: "CAL-other" };
    assert.deepEqual(await refused(RUN, named, { requestId: "calibrate-1" }), reused, name);
  }
  assert.deepEqual([written(), calculated()], [before, 1]);
  const ids = ["calibrate-2", "calibrate-3"];
  const next = [];
  for (const requestId of ids) next.push((await ipc.call(RUN, fit, { requestId })).attemptId);
  assert.deepEqual(
    next,
    ids.map(id => "CAL-" + digest(id).slice(0, 12)),
  );
});

test("an unknown column is named before Python starts, and a calibration leaves neither a run nor a target", async t => {
  const { ipc, ws, base, written, project, fit, calculated } = await calibrationHost(t);
  const { source } = fit;
  const xy = { source, x: "x", y: "y" };
  const dest = path.join(base, "out.csv");
  const files = () => fs.readdirSync(project.dir, { recursive: true }).toSorted();
  const before = [written(), files()];
  const filters = [
    { id: "x", op: "present" },
    { id: "Y", op: "present" },
  ];
  const sort = [{ id: "x" }, { id: "Y" }];
  const fits: [field: string, params: object][] = [
    ["x", { x: "Y" }],
    ["y", { y: "Y" }],
    ["sigma", { sigma: "Y" }],
    ["filters", { filters }],
    ["sort", { sort }],
  ];
  const rows: [method: string, field: string, params: object][] = [
    ...fits.map(([field, params]): [string, string, object] => [RUN, field, { ...fit, ...params }]),
    ...fits.map(([field, params]): [string, string, object] => ["calibration.preview", field, { ...fit, ...params }]),
    ["table.query", "filters", { source, filters }],
    ["table.query", "sort", { source, sort }],
    ["table.query", "columns", { source, columns: ["x", "Y"] }],
    ["table.statistics", "columns", { source, columns: ["Y"] }],
    ["plot.query", "ys", { ...xy, ys: ["y", "Y"] }],
    ["plot.query", "low", { ...xy, low: "Y" }],
    ["plot.query", "high", { ...xy, high: "Y" }],
    ["plot.nearest", "pickY", { ...xy, at: 1, pickY: "Y" }],
    ["plot.nearest", "y", { ...xy, at: 1, ys: ["y"], y: "Y" }],
    ["data.export", "columns", { source, dest, columns: ["Y"] }],
    ["data.export", "x", { source, dest, x: "Y", xRange: [1, 2] }],
  ];
  for (const client of [ipc, ws])
    for (const [method, field, params] of rows) {
      if (method === "data.export" && client === ws) continue;
      const answer = await client.refused(method, params, { requestId: "calibrate-1" });
      assert.deepEqual(answer, ["INVALID_REQUEST", `Unknown column "Y" in ${field}`], `${client.name} ${method}`);
    }
  const range = await ipc.refused("data.export", { source, dest, xRange: [1, 2] });
  assert.deepEqual(range, ["INVALID_REQUEST", "x is required with xRange"]);
  assert.deepEqual([written(), files()], before);
  assert.equal(calculated(), 0);
  // The ID is still free, and what a method does not read is not looked at: the window sends its whole view.
  assert.equal((await ws.call(RUN, { ...fit, low: "Y" }, { requestId: "calibrate-1" })).report.n, 4);
  const view = { source, x: "Y", y: "Y", sigma: "Y", low: "Y" };
  assert.equal((await ws.call("table.query", view)).total, 4);
  assert.equal((await ws.call("plot.query", { ...xy, y: "Y", ys: ["y"] })).total, 4);
  assert.ok((await ipc.call("data.export", { ...view, dest, rawBytes: true, columns: ["Y"] })).digest);
});

test("science.calibration.run: equal requests at the same time are calculated once", async t => {
  const { ipc, ws, written, journal, fit, python, calculated } = await calibrationHost(t);
  const meta = { requestId: "calibrate-1" };
  // While there is no Python, no run is requested: both get the error, and the ID can be used again.
  python.atStart = () => "no-python";
  const before = written().events;
  const failed = ["SERVICE_ERROR", "spawn no-python ENOENT"];
  assert.deepEqual(await Promise.all([ipc, ws].map(({ refused }) => refused(RUN, fit, meta))), [failed, failed]);
  assert.deepEqual([calculated(), written().events], [1, before]);

  const [first, second, other] = await Promise.all([
    ipc.call(RUN, fit, meta),
    ipc.call(RUN, { ...fit, any: false }, meta),
    ipc.refused(RUN, { ...fit, model: "quadratic" }, meta),
  ]);
  assert.deepEqual([second, other], [first, reused]);
  assert.equal(calculated(), 2);
  const again = { attemptId: first.attemptId };
  const records = await Promise.all([1, 2].map(() => ipc.call(RERUN, again, { requestId: "verify-1" })));
  assert.deepEqual(records[0], records[1]);
  assert.equal(calculated(), 3);
  // What is in the journal is answered while another calibration runs.
  const running = ipc.call(RUN, { ...fit, model: "quadratic" }, { requestId: "next" });
  assert.deepEqual(await ipc.call(RUN, fit, meta), first);
  await running;
  assert.deepEqual(
    journal()
      .slice(before)
      .map(e => e.requestId),
    ["calibrate-1/target", "calibrate-1/run", "calibrate-1", "verify-1", "next/target", "next/run", "next"],
  );
});

test("science.calibration.run: the journal has the run before the fit starts, with the environment of that process", async t => {
  const { ipc, project, journal, fit, python } = await calibrationHost(t);
  let atRequest: unknown;
  onRunRequested(project, () => {
    const { stdin } = python.child!;
    // The process reads what to do from its input, and that is still open and has only the question for the versions.
    atRequest = [python.count, stdin!.writableEnded, project.results.size, execution(project)];
  });
  const { attemptId } = await ipc.call(RUN, { ...fit, attemptId: "mine" }, { requestId: "calibrate-1" });
  assert.deepEqual(atRequest, [1, false, 0, { mine: ["incomplete", "current"] }]);
  const run = journal().find(e => e.type === "RunRequested")!.data;
  assert.equal(run.environment, project.json(await new ScienceWorkerClient().environment()));
  assert.equal(run.environment, project.results.get(attemptId)!.environmentDigest);
  assert.equal(python.count, 1, "one process for the versions and the fit");
  assert.deepEqual(
    project.graphSnapshot().edges.filter(e => e.kind === "targets" && e.from === "attempt:mine").length,
    1,
  );
});

test("science.calibration.run: a fit that fails or is cancelled ends in the journal, and a repeat gets the same answer", async t => {
  const { ipc, ws, server, project, projectId, root, send, written, journal, fit, calculated } =
    await calibrationHost(t);
  const good = await ipc.call(RUN, { ...fit, attemptId: "good" }, { requestId: "good" });
  const few = { ...fit, filters: [{ id: "x", op: ">", value: 2 }] };
  const ends = [
    ["bad", few, "failed", ["INVALID_REQUEST", "Insufficient degrees of freedom"]],
    ["stopped", { ...fit, sigma: "y" }, "cancelled", ["INVALID_REQUEST", "Cancelled by client request"]],
  ] as const;
  for (const [attemptId, params, outcome, answer] of ends) {
    if (outcome === "cancelled") onRunRequested(project, () => cancel(project));
    const count = calculated();
    const { events } = written();
    const send = ({ refused }: typeof ipc) => refused(RUN, { ...params, attemptId }, { requestId: attemptId });
    assert.deepEqual(await Promise.all([send(ipc), send(ws)]), [answer, answer], outcome);
    assert.equal((await ipc.call("data.operation.get")).state, outcome);
    assert.equal(calculated(), count + 1);
    // No target: it would make the good result outdated.
    const [run, end, ...more] = journal().slice(events);
    assert.deepEqual([run.type, run.requestId, more], ["RunRequested", attemptId + "/run", []]);
    assert.deepEqual([end.type, end.requestId], ["AttemptTerminal", attemptId]);
    const { reason } = project.terminals.get(attemptId)!;
    assert.deepEqual([end.data.outcome, reason, end.data.code], [outcome, answer[1], answer[0]]);
    assert.deepEqual(execution(project)[attemptId], [outcome, "stale"]);
    assert.deepEqual(execution(project).good, ["complete", "current"]);
  }
  assert.deepEqual(
    written().files.filter(name => name.endsWith(".csv")),
    [],
  );

  const before = written();
  const count = calculated();
  const repeats = async () => {
    for (const { name, refused, call } of [ipc, ws]) {
      for (const [attemptId, params, , answer] of ends) {
        const meta = { requestId: attemptId };
        assert.deepEqual(await refused(RUN, { ...params, attemptId }, meta), answer, name);
        assert.deepEqual(await refused(RUN, { ...params, attemptId, any: true }, meta), reused, name);
        assert.deepEqual(await refused(RUN, { ...params, attemptId: "other" }, meta), reused, name);
        assert.deepEqual(await refused(RUN, { ...params, attemptId }, { requestId: "new" }), taken, name);
      }
      assert.deepEqual(await call(RUN, { ...fit, attemptId: "good" }, { requestId: "good" }), good, name);
    }
  };
  await repeats();
  assert.deepEqual(written(), before);
  await send("host.projects.close", { projectId });
  await send("host.projects.open", { root });
  await repeats();
  assert.deepEqual([journal().length, calculated()], [before.events, count]);

  // The target changes with the first good result for it.
  await ipc.call(RUN, { ...fit, sigma: "y", attemptId: "new" }, { requestId: "new" });
  const now = execution(server.openProject(root).project);
  assert.deepEqual(
    [now.new, now.good],
    [
      ["complete", "current"],
      ["complete", "stale"],
    ],
  );
  assert.deepEqual(
    journal()
      .slice(before.events)
      .map(e => e.requestId),
    ["new/run", "new/target", "new"],
  );
});

test("science.calibration.run: cancelled before the run is in the journal, it leaves nothing, and the ID is free", async t => {
  const { ipc, project, written, fit, python } = await calibrationHost(t);
  const before = written().events;
  const meta = { requestId: "calibrate-1" };
  const stop = () => cancel(project);
  for (const cancelLater of [
    () => setImmediate(stop),
    // The process has stated its versions, but the host has not read them yet.
    () => queueMicrotask(() => python.child!.stdout!.prependOnceListener("data", stop)),
  ]) {
    python.atStart = () => void cancelLater();
    await ipc.refused(RUN, fit, meta);
    assert.equal((await ipc.call("data.operation.get")).state, "cancelled");
    assert.equal(written().events, before);
  }
  assert.equal((await ipc.call(RUN, fit, meta)).report.n, 4);
});

test("science.calibration.run: a host that ends during the fit leaves a run that the next one marks as unknown", async t => {
  const { ipc, ws, server, base, project, projectId, send, fit, calculated } = await calibrationHost(t);
  const root = path.join(base, "after");
  const copy = () => fs.cpSync(project.root, root, { recursive: true, filter: file => !/\.sqlite(-\w+)?$/.test(file) });
  onRunRequested(project, copy);
  await ipc.call(RUN, fit, { requestId: "calibrate-1" });
  await send("host.projects.close", { projectId });
  await send("host.projects.open", { root });
  const count = calculated();
  const attempts = () => server.openProject(root).project.summary().attempts;
  const [{ id, execution: outcome }, ...more] = attempts();
  assert.deepEqual([outcome, more], ["unknown", []]);
  for (const { name, refused } of [ipc, ws]) {
    assert.equal((await refused(RUN, fit, { requestId: "calibrate-1" }))[0], "ATTEMPT_UNCERTAIN", name);
    const other = await refused(RUN, { ...fit, model: "quadratic" }, { requestId: "calibrate-1" });
    assert.deepEqual(other, reused, name);
    const end = await refused(RUN, { ...fit, attemptId: id }, { requestId: `reconcile/${id}/unknown` });
    assert.deepEqual(end, reused, "the ID of the event that ended it");
  }
  assert.equal(calculated(), count);
  await ipc.call(RUN, fit, { requestId: "2-calibrate" });
  // Opened again, an ended run gets no second end.
  await send("host.projects.close", { projectId });
  await send("host.projects.open", { root });
  assert.deepEqual(
    attempts().map(a => a.execution),
    ["unknown", "complete"],
  );
});

test("science.calibration.run: an attempt that another run has taken meanwhile leaves no trace", async t => {
  const { ipc, project, written, fit, python } = await calibrationHost(t);
  let before = written().events;
  python.atStart = () => {
    seedResult(project, "mine", [quantity(project, "T", 1)]);
    before = written().events;
  };
  assert.deepEqual(await ipc.refused(RUN, { ...fit, attemptId: "mine" }, { requestId: "calibrate-1" }), taken);
  assert.equal(written().events, before);
});

test("plot.convertAxes: asks the science worker for both axes, without a project", async t => {
  const { ipc, ws, send } = await dataHost(t);
  let answer: () => unknown = () => ({
    // 0 and 1 of the right axis in the unit of the left one: °C to K, and km to m.
    items: [273.15, 274.15, 0, 1000].map(convertedRight => ({ unitsCompatible: true, convertedRight })),
  });
  const calls: unknown[][] = [];
  t.mock.method(ScienceWorkerClient.prototype, "call", (...args: unknown[]) => {
    calls.push(args);
    return Promise.resolve().then(answer);
  });
  const params = {
    left: { xAxis: { unit: "K" }, yAxis: { unit: "m" } },
    right: { xAxis: { unit: "degC" }, yAxis: { unit: 5 } },
  };
  const side = (unit: string, value: number) => ({ unit, value });
  const pairs = [
    [side("K", 0), side("degC", 0)],
    [side("K", 0), side("degC", 1)],
    [side("m", 0), side("5", 0)],
    [side("m", 0), side("5", 1)],
  ];
  const scales = [
    { offset: 273.15, scale: 1 },
    { offset: 0, scale: 1000 },
  ];
  assert.deepEqual(await send("plot.convertAxes", params), scales);
  for (const { call } of [ipc, ws]) assert.deepEqual(await call("plot.convertAxes", params, closed), scales);
  assert.deepEqual(calls, Array(3).fill(["quantity.compare", { pairs }]));

  answer = () => ({
    items: [true, true, true, false].map(unitsCompatible => ({ unitsCompatible, convertedRight: 1 })),
  });
  assert.equal(await ws.call("plot.convertAxes", params), null);
  answer = () => {
    throw new Error("No Python");
  };
  assert.deepEqual(await ws.refused("plot.convertAxes", params), ["SERVICE_ERROR", "No Python"]);
  assert.equal(calls.length, 5);
  assert.equal((await ws.refused("plot.convertAxes", { left: params.left }))[0], "INVALID_REQUEST");
  assert.equal(calls.length, 5, "params without an axis do not reach the worker");
});
