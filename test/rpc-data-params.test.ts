// @story US-050, US-113
// The params of the data and comparison methods (R3, #63): what the window, the CLI (`adept data PROJECT METHOD JSON`) and
// the tests send, and odd input. A row is one request and its outcome: a part of the answer, or the failure code. What the
// methods do with good params is in host-data.test.ts and host-comparison.test.ts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  canonical,
  digest,
  isRpcMethod,
  RPC_COMMON_ERRORS,
  rpcMethods,
  type ServiceError,
  type TypedArtifactRef,
} from "../packages/contracts/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";
import { ScienceWorkerClient } from "../packages/science/src/index.ts";
import type { Project } from "../packages/storage/src/index.ts";
import { dataHost, figure, quantity, seedDataset, seedResult, table, type Client } from "./data-fixture.ts";
import type { Meta } from "./rpc-fixture.ts";

type Outcome = [label: string, params: unknown, expected: unknown];
const refused = "INVALID_REQUEST";
/** What a method answers for params that are no object. */
const noObject = (expected: unknown): Outcome[] => [
  ["params that are a text", "x", expected],
  ["params that are a list", [], expected],
];

/** Sends the rows in order. `show` picks what a row says of a good answer. A code must be declared in the map. */
async function check(
  { call }: Client,
  method: string,
  rows: Outcome[],
  show: (answer: RpcResult) => unknown = () => "ok",
  meta?: Meta,
) {
  for (const [label, params, expected] of rows) {
    const actual = await call(method, params as object, meta).then(show, (err: ServiceError) => err.failure.code);
    assert.deepEqual(actual, expected, `${method}: ${label}`);
    if (!isRpcMethod(method) || typeof expected !== "string" || !/^[A-Z_]{4,}$/.test(expected)) continue;
    const declared: string[] = [...RPC_COMMON_ERRORS, ...rpcMethods[method].errors];
    assert.ok(declared.includes(expected), `${method} does not declare ${expected}`);
  }
}

const COLUMNS = [
  { id: "x", unit: "s", semanticId: "time" },
  { id: "y", unit: "m" },
  { id: "name", type: "string" as const },
];
const CSV = "x,y,name\n1,2.1,a\n2,3.9,b\n3,6.1,a\n4,8,=c\n";

/** What the window keeps for a table and sends with every request for it. */
const VIEW = { x: "x", y: "y", offset: 0, search: "", filters: [], sort: [], hidden: [], model: "linear" };
/** The same after every control was used. */
const FULL_VIEW = {
  ...VIEW,
  search: "a",
  filters: [
    { id: "x", op: ">=", value: "1" },
    { id: "y", op: "present", value: "" },
  ],
  sort: [{ id: "y", desc: true }, { id: "x" }],
  hidden: ["name"],
  any: false,
  more: ["x"],
  sigma: "",
  low: "",
  high: "",
  original: true,
  full: true,
  safe: false,
  bom: true,
  sep: ";",
};

async function fixture(t: TestContext) {
  let ref = {} as ReturnType<typeof seedDataset>;
  let observations = {};
  const host = await dataHost(t, project => {
    ref = seedDataset(project, "d", COLUMNS, CSV);
    const rows = table(project, "rows", COLUMNS.slice(0, 2), "x,y\n1,1\n2,2\n3,3\n");
    observations = seedResult(project, "R1", [rows]).rows;
  });
  // The window names a table by the three fields, or sends the whole entry of a list with a label.
  const source = { datasetId: ref.datasetId, revision: ref.revision, digest: ref.digest };
  return { ...host, ref: { ...ref, label: "D" }, source, observations };
}

/** Selections of rows that every method that reads a table understands. `total` is how many of the 4 rows are left. */
const selections = (base: object): Outcome[] => [
  ["the view of the window", { ...VIEW, ...base }, 4],
  ["the view after every control", { ...FULL_VIEW, ...base }, 2],
  ["a number as text and as a number", { ...base, filters: [{ id: "x", op: ">", value: 2 }] }, 2],
  ["any", { ...base, any: true, filters: ["1", "2"].map(value => ({ id: "x", op: "=", value })) }, 2],
  ["null", { ...base, filters: [{ id: "x", op: "null" }] }, 0],
  ["an unfinished filter", { ...base, filters: [{ id: "x", op: "=", value: "" }] }, 0],
  ["an unknown column", { ...base, filters: [{ id: "z", op: "=", value: 1 }] }, refused],
  ["an unknown operator", { ...base, filters: [{ id: "x", op: "~", value: 1 }] }, refused],
  ["a filter without a value", { ...base, filters: [{ id: "x", op: "=" }] }, refused],
  ["filters that are null", { ...base, filters: null }, refused],
  ["filters that are a text", { ...base, filters: "x" }, refused],
  ["one filter without a list", { ...base, filters: { id: "x", op: ">", value: 2 } }, refused],
  // Each of these would answer for other rows than the client meant.
  ["filters that are an empty object", { ...base, filters: {} }, refused],
  ["a filter with null", { ...base, filters: [{ id: "x", op: "!=", value: null }] }, refused],
  ["a misspelled field", { ...base, filter: [{ id: "x", op: ">", value: 2 }] }, refused],
  ["a misspelled field of a filter", { ...base, filters: [{ id: "x", op: ">", value: 2, or: true }] }, refused],
  ["any as text", { ...base, any: "false", filters: ["1", "2"].map(value => ({ id: "x", op: "=", value })) }, refused],
  ["a search with a number", { ...base, search: 2 }, refused],
  ["a search with false", { ...base, search: false }, refused],
];

test("table.query, table.statistics, plot.*, calibration.preview: which rows and columns", async t => {
  const { ws, ref, source, observations } = await fixture(t);
  const xy = { source, x: "x", y: "y" };
  const sources: Outcome[] = [
    ["the whole entry of a list", { ...xy, source: ref }, 4],
    ["no source", { ...xy, source: undefined }, refused],
    ["a source that is a text", { ...xy, source: "d" }, refused],
    ["a source that is null", { ...xy, source: null }, refused],
    ["another digest", { ...xy, source: { ...source, digest: "0".repeat(64) } }, refused],
    ["a revision as text", { ...xy, source: { ...source, revision: "1" } }, refused],
    ["a result and a dataset", { ...xy, source: { ...observations, datasetId: "d" } }, refused],
    ["the table of a result", { ...xy, source: observations }, 3],
    ["with the warning of the window", { ...xy, source: { ...observations, warning: "old", label: undefined } }, 3],
    ...noObject(refused),
  ];
  const total = (answer: { total: number }) => answer.total;
  await check(ws, "table.query", [...sources, ...selections({ source })], total);
  await check(ws, "plot.query", [...sources, ...selections(xy)], total);
  await check(
    ws,
    "calibration.preview",
    [
      ["no model", xy, refused],
      ...[...sources, ...selections(xy)].map(([label, params, expected]): Outcome => [
        label,
        typeof params === "object" && !Array.isArray(params) ? { model: "linear", ...params } : params,
        expected,
      ]),
      ["a model that is not there", { ...xy, model: "cubic" }, refused],
      ["a weight", { ...xy, model: "linear", sigma: "y" }, 4],
      ["a misspelled weight", { ...xy, model: "linear", Sigma: "y" }, refused],
      ["a weight that is no column", { ...xy, model: "linear", sigma: "z" }, refused],
      ["no x", { source, y: "y", model: "linear" }, refused],
    ],
    total,
  );
  const statistics = selections({ source });
  await check(ws, "table.statistics", statistics, answer => answer.x.N);
  await check(
    ws,
    "table.statistics",
    [
      ["one column", { source, columns: ["x"] }, ["x"]],
      ["an empty list means all", { source, columns: [] }, ["x", "y"]],
      ["null means all", { source, columns: null }, ["x", "y"]],
      ["a text", { source, columns: "xy" }, refused],
      ["an unknown column", { source, columns: ["z"] }, refused],
      ["a range, which only a plot has", { source, xRange: [1, 2] }, refused],
    ],
    Object.keys,
  );
});

test("table.query: which page, in which order", async t => {
  const { ws, source } = await fixture(t);
  const ids = ({ rows }: { rows: number[][] }) => rows.map(row => row[0]);
  await check(
    ws,
    "table.query",
    [
      ["the window, a jump", { ...VIEW, source, offset: 2 }, [3, 4]],
      ["the window, a row", { ...VIEW, source, rowId: 4 }, [4]],
      ["the window, a row that is no number", { ...VIEW, source, rowId: null }, [1, 2, 3, 4]],
      ["row 0", { source, rowId: 0 }, [1, 2, 3, 4]],
      ["a row outside", { source, rowId: 9 }, refused],
      ["a row as text", { source, rowId: "4" }, [4]],
      ["a row that is no number at all", { source, rowId: "last" }, refused],
      ["the CLI, an offset as text", { source, offset: "2" }, [3, 4]],
      ["half a row", { source, offset: 1.5 }, [2, 3, 4]],
      ["before the first", { source, offset: -1 }, [1, 2, 3, 4]],
      ["null offset", { source, offset: null }, refused],
      ["an offset that is no number", { source, offset: "all" }, refused],
      ["an offset that is true", { source, offset: true }, refused],
      ["a list as offset", { source, offset: [1] }, refused],
      ["descending", { source, sort: [{ id: "y", desc: true }] }, [4, 3, 2, 1]],
      ["an unknown column to sort", { source, sort: [{ id: "z" }] }, refused],
      ["null sort", { source, sort: null }, refused],
      ["a sort that is an object", { source, sort: {} }, refused],
      ["descending as text", { source, sort: [{ id: "y", desc: "false" }] }, refused],
      ["another name for the direction", { source, sort: [{ id: "y", descending: true }] }, refused],
      // Kept from an older window, or not used by the host.
      ["odd fields of the view", { source, hidden: null, more: "x", full: 1, sep: 5 }, [1, 2, 3, 4]],
      ["columns", { source, columns: ["name", "x"] }, [1, 2, 3, 4]],
      ["columns that are an object", { source, columns: { x: true } }, refused],
      ["an unknown column", { source, columns: ["z"] }, refused],
    ],
    ids,
  );
});

test("plot.query and plot.nearest: which part of the plot", async t => {
  const { ws, source } = await fixture(t);
  const xy = { ...VIEW, source };
  await check(
    ws,
    "plot.query",
    [
      ["the window", { ...xy, ys: ["y", "x"] }, [4, ["x", "y", "x"], false]],
      ["the window, a range", { ...FULL_VIEW, source, xRange: [1, 2], ys: ["y"] }, [1, ["x", "y"], true]],
      ["the window, the range taken back", { ...xy, xRange: null, ys: ["y"] }, [4, ["x", "y"], false]],
      ["error bars", { ...xy, sigma: "y", low: "x", high: "x" }, [4, ["x", "y", "y", "x", "x"], false]],
      ["empty lines", { ...xy, ys: [] }, [4, ["x", "y"], false]],
      ["null lines", { ...xy, ys: null, sigma: null }, [4, ["x", "y"], false]],
      ["the CLI, a range as text", { ...xy, xRange: ["1", "2"] }, [2, ["x", "y"], true]],
      ["an open range", { ...xy, xRange: [1, null] }, refused],
      ["a range that is no list", { ...xy, xRange: 5 }, refused],
      ["one end", { ...xy, xRange: [1] }, refused],
      ["an empty range", { ...xy, xRange: [] }, refused],
      ["a misspelled range", { ...xy, xrange: [1, 2] }, refused],
      ["original as text", { ...xy, original: "false" }, refused],
      ["no x", { source, y: "y" }, refused],
      ["no y", { source, x: "x" }, refused],
      ["an unknown column", { ...xy, y: "z" }, refused],
      ["a column in a list", { ...xy, sigma: ["y"] }, refused],
    ],
    ({ total, fields, ranged }) => [total, fields, ranged],
  );
  const nearest = { ...xy, at: 2.2 };
  await check(
    ws,
    "plot.nearest",
    [
      ["an older window", nearest, 2],
      ["the window", { ...nearest, ys: ["y"], pickY: "y", nearY: 8, spanX: 4, spanY: 8 }, 2],
      ["the window, every point", { ...nearest, original: true, pickY: "y", nearY: 8, spanX: 9, spanY: 1 }, 4],
      ["null place", { ...nearest, original: true, nearY: null, spanX: null, spanY: null }, 2],
      ["the CLI, numbers as text", { ...nearest, original: true, at: "2", nearY: "8", spanX: "9", spanY: "1" }, 4],
      ["no place", xy, refused],
      ["null", { ...xy, at: null }, refused],
      ["no span", { ...nearest, original: true, nearY: 8 }, refused],
      ["a place that is no number", { ...xy, at: "left" }, refused],
      ["a place that is true", { ...xy, at: true }, refused],
      ["a misspelled place", { ...nearest, original: true, NearY: 8, spanX: 9, spanY: 1 }, refused],
      ["an unknown column", { ...nearest, pickY: "z" }, refused],
    ],
    row => row[0],
  );
});

test("science.calibration.run: what is fitted, and what gets into the journal", async t => {
  const { ws, source, ref, project } = await fixture(t);
  const fit = { source, x: "x", y: "y", model: "linear" };
  const run = "science.calibration.run";
  const named = (params: object) => ({ ...fit, ...params });
  /** What is refused, and how many events it leaves in the journal. */
  const bad: [label: string, params: unknown, code: string, events: number][] = [
    ["no model", { ...fit, model: undefined }, refused, 0],
    ["an unknown model", named({ model: "cubic" }), refused, 0],
    ["an unknown column", named({ y: "z" }), refused, 0],
    ["an attempt with a space", named({ attemptId: "a b" }), refused, 0],
    ["an attempt in a list", named({ attemptId: ["a b"] }), refused, 0],
    ["an attempt of a result", named({ attemptId: "R1" }), refused, 0],
    ["a rerun of another kind", named({ rerun: "R1" }), refused, 0],
    ["a rerun of nothing", named({ rerun: "none" }), refused, 0],
    ["a source that is a text", named({ source: "d" }), refused, 0],
    ["filters that are null", named({ filters: null }), refused, 0],
    ["a request that is a number", { ...fit, requestId: 5 }, refused, 0],
    ["params that are a text", "x", refused, 0],
  ];
  for (const [label, params, code, events] of bad) {
    const before = project.events.length;
    await check(ws, run, [[label, params, code]]);
    assert.equal(project.events.length - before, events, label);
  }
  // The whole view of the window, and the sources that it knows. The target keeps the source as it was sent.
  const inputs = (attemptId: string) => JSON.parse(String(project.bytes(project.jobs.get(attemptId)!.target)));
  const all = { ...FULL_VIEW, search: "", sigma: "y", low: "x", ys: undefined };
  const { report } = await ws.call(run, { ...all, source: ref, attemptId: "view" }, { requestId: "view" });
  assert.equal(report.n, 4);
  assert.deepEqual(inputs("view"), {
    source: ref,
    x: "x",
    y: "y",
    sigma: "y",
    filters: all.filters,
    search: "",
    any: false,
    model: "linear",
    block: false,
  });
  // Fields without a value, and the project and the request in the params.
  const empty = { sigma: null, filters: [], search: null, any: null, block: null, attemptId: null, rerun: null };
  const { projectId } = project;
  const first = await ws.call(run, { ...fit, ...empty, projectId, requestId: "in-params" });
  assert.deepEqual(await ws.call(run, fit, { requestId: "in-params" }), first);
  // A rerun over RPC names the inputs as the run keeps them.
  const kept = inputs(first.attemptId);
  const rerun = { ...kept, rerun: first.attemptId };
  assert.equal((await ws.call(run, { ...rerun }, { requestId: "again" })).passed, true);
  await check(ws, run, [["a rerun with other inputs", { ...rerun, search: "a" }, refused]]);
  await check(ws, run, [["a rerun with a field more", { ...rerun, offset: 0 }, refused]]);
  // Each of these would run, and not as the client meant.
  const before = project.events.length;
  await check(ws, run, [
    ["a misspelled weight", named({ sigmaY: "y" }), refused],
    ["a misspelled filter", named({ filter: [{ id: "x", op: ">", value: 1 }] }), refused],
    ["any as text", named({ any: "false" }), refused],
    ["block as text", named({ block: "false" }), refused],
  ]);
  assert.equal(project.events.length, before);
});

test("data.export: what is written, and what its provenance says", async t => {
  const { ipc, base, source, ref } = await fixture(t);
  const folder = path.join(base, "out");
  fs.mkdirSync(folder);
  const dest = path.join(folder, "rows.csv");
  const written = () => {
    const files = Object.fromEntries(
      fs.readdirSync(folder).map(name => [name, fs.readFileSync(path.join(folder, name), "utf8")]),
    );
    for (const name of Object.keys(files)) fs.rmSync(path.join(folder, name));
    return files;
  };
  /** The lines of the file, or the code. */
  const exported = async (params: object) => {
    const code = await ipc.call("data.export", { source, dest, ...params }).then(
      () => null,
      (err: ServiceError) => err.failure.code,
    );
    const { "rows.csv": text, ...others } = written();
    if (code) assert.deepEqual([text, others], [undefined, {}], "nothing is left");
    return code ?? text.trimEnd().split(/\r?\n/);
  };
  const all = ["x [s],y [m],name", "1.0,2.1,a", "2.0,3.9,b", "3.0,6.1,a", "4.0,8.0,'=c"];
  const window = { rawBytes: false, columns: ["x", "name"], safe: true, bom: false, separator: "," };
  const rows: [label: string, params: object, expected: unknown][] = [
    ["the source view of the window", { safe: true }, all],
    ["the window, all rows", window, ["x [s],name", "1.0,a", "2.0,b", "3.0,a", "4.0,'=c"]],
    [
      "the window, the filtered rows",
      { ...FULL_VIEW, ...window, safe: false, separator: ";", columns: ["name", "x"] },
      ["name;x [s]", "a;3.0", "a;1.0"],
    ],
    ["the window, cells", { ...VIEW, ...window, rowRange: [1, 2] }, ["x [s],name", "2.0,b", "3.0,a"]],
    ["the window, a range", { ...VIEW, ...window, xRange: [3, 4] }, ["x [s],name", "3.0,a", "4.0,'=c"]],
    ["the window, the raw file", { ...window, rawBytes: true }, CSV.trimEnd().split("\n")],
    ["a tab", { columns: ["x", "y"], separator: "\t", xRange: [4, 9], x: "x" }, ["x [s]\ty [m]", "4.0\t8.0"]],
    ["no columns means all", { columns: [] }, all],
    ["null range", { rowRange: null, xRange: null, columns: null }, all],
    ["a separator that is too long", { separator: ";;" }, refused],
    ["null separator", { separator: null }, refused],
    ["cells outside", { rowRange: [1, 9] }, refused],
    ["cells as text", { rowRange: ["1", "2"] }, refused],
    ["half a cell", { rowRange: [0.5, 2] }, refused],
    ["cells that are no numbers", { rowRange: [null, 2] }, refused],
    ["a range without x", { xRange: [1, 2] }, refused],
    ["no file", { dest: undefined }, refused],
    ["empty file", { dest: "" }, refused],
    ["a file that is no text", { dest: 5 }, refused],
    ["a source that is a text", { source: "d" }, refused],
    // Each of these would write something else than the client meant.
    ["a misspelled range", { rowrange: [1, 2] }, refused],
    ["the raw file as text", { rawBytes: "true" }, refused],
    ["not safe with null", { safe: null, columns: ["name"] }, refused],
    ["safe as text", { safe: "false", columns: ["name"] }, refused],
  ];
  for (const [label, params, expected] of rows) assert.deepEqual(await exported(params), expected, label);

  // The window names the project and no request in `meta`; the CLI both.
  const query = { ...VIEW, source: ref, columns: ["x"], rowRange: [0, 0] };
  await ipc.call("data.export", { ...query, dest }, { requestId: "export" });
  const { "rows.csv.provenance.json": provenance } = written();
  const { sha, ...rest } = JSON.parse(provenance);
  assert.deepEqual([typeof sha, rest], ["string", { source: ref, rows: 1, query }]);
});

test("dataset.import.*: what an import sends, and what is kept of it", async t => {
  const { ipc, ws, base, project } = await fixture(t);
  const file = path.join(base, "new.csv");
  fs.writeFileSync(file, "x;y\n1,5;NA\n2;4\n");
  const begin = async () => (await ipc.call("dataset.import.begin", { file })).token as string;
  const token = async () => ({ token: await begin() });
  const kept = () => fs.readdirSync(project.dir).filter(name => name.endsWith(".upload")).length;
  await check(
    ws,
    "dataset.import.begin",
    [
      ["the window", {}, 0],
      ["no params", undefined, 0],
      ["null file", { file: null }, 0],
      ["empty file", { file: "" }, 0],
      ["a file of this computer", { file }, refused],
      ["a file that is no text", { file: [file] }, refused],
      ["a misspelled file", { path: file }, 0],
      ...noObject(refused),
    ],
    answer => Object.keys(answer).indexOf("token"),
  );
  await check(ipc, "dataset.import.begin", [["a file that is no text", { file: 5 }, refused]]);
  assert.equal(kept(), 5);

  const upload = await ws.call("dataset.import.begin", {});
  const data = Buffer.from("x\n1\n").toString("base64");
  await check(ws, "dataset.import.append", [
    ["the window", { ...upload, offset: 0, data }, "ok"],
    ["an offset as text", { ...upload, offset: "4", data }, refused],
    ["another offset", { ...upload, offset: 0, data }, refused],
    ["no offset", { ...upload, data }, refused],
    ["no token", { offset: 4, data }, refused],
    ["an unknown token", { token: "none", offset: 4, data }, refused],
    ["a token in a list", { token: [upload.token], offset: 4, data }, refused],
    ["too much at once", { ...upload, offset: 4, data: "A".repeat(1400004) }, refused],
    ["no data", { ...upload, offset: 4 }, refused],
    ["data that are a number", { ...upload, offset: 4, data: 5 }, refused],
    ["data that are a list", { ...upload, offset: 4, data: [50, 10] }, refused],
    ["a local file", { ...(await token()), offset: 0, data }, refused],
  ]);
  await check(ws, "dataset.import.cancel", [
    ["the window", upload, "ok"],
    ["a second time", upload, refused],
    ["no token", {}, refused],
  ]);

  // The window sends the ending of the file as its format. Every one that the worker does not know is read as CSV.
  const options = { format: "csv", separator: ";", encoding: "utf8", header: true, decimal: ",", missing: ["NA"] };
  const one = await token();
  const preview = (more: object) => ({ ...one, options: { ...options, ...more } });
  await check(
    ws,
    "dataset.import.preview",
    [
      ["the window", preview({}), ["number", "integer"]],
      ["the ending of the file", preview({ format: "txt" }), ["number", "integer"]],
      ["the least", { ...one, options: { format: "csv", separator: ";" } }, ["string", "string"]],
      ["cp1251, no header", preview({ encoding: "cp1251", header: false }), ["string", "string"]],
      ["no separator", { ...one, options: { format: "csv", separator: "", decimal: "," } }, ["string"]],
      ["another encoding", preview({ encoding: "latin1" }), refused],
      ["another separator", preview({ separator: "|" }), refused],
      ["no options", one, refused],
      ["options that are a text", { ...one, options: "csv" }, refused],
      ["no format", { ...one, options: {} }, refused],
      ["null encoding", preview({ encoding: null }), refused],
      ["null missing", preview({ missing: null }), refused],
      ["no token", { options }, refused],
      ["an unknown token", { token: "none", options }, refused],
      // The preview would show something else than the client meant.
      ["null header", preview({ header: null }), refused],
      ["the header as text", preview({ header: "false" }), refused],
      ["missing as text", preview({ missing: "NA" }), refused],
      ["a misspelled option", preview({ decimal: undefined, Decimal: "," }), refused],
      ["another decimal point", preview({ decimal: "comma" }), refused],
    ],
    answer => answer.columns.map((c: { type: string }) => c.type),
  );
  await ws.call("dataset.import.cancel", one);

  const columns = ["x", "y"].map((id, i) => ({ id, label: id.toUpperCase(), type: "number", nullable: i > 0 }));
  const commit = "dataset.import.commit";
  const bad: Outcome[] = [
    ["no columns", { options }, refused],
    ["empty columns", { options, columns: [] }, refused],
    ["an unknown type", { options, columns: [{ ...columns[0], type: "float" }, columns[1]] }, refused],
    ["an unknown field of a column", { options, columns: [{ ...columns[0], units: "m" }] }, refused],
    ["the same ID twice", { options, columns: [columns[0], columns[0]] }, refused],
    ["another width", { options, columns: [columns[0]] }, refused],
    ["no options", { columns }, refused],
    ["options that are null", { columns, options: null }, refused],
    ["a dataset ID with a space", { options, columns, datasetId: "a b" }, refused],
    ["a dataset ID in a list", { options, columns, datasetId: ["a b"] }, refused],
    ["a revision as text", { options, columns, datasetId: "d", expectedRevision: "1" }, refused],
    ["no revision", { options, columns, datasetId: "d" }, refused],
  ];
  const before = project.events.length;
  for (const [label, params, expected] of bad) {
    const { token } = await ipc.call("dataset.import.begin", { file });
    await check(ws, commit, [[label, { token, ...(params as object) }, expected]]);
    await ws.call("dataset.import.cancel", { token });
  }
  assert.equal(project.events.length, before);
  // The window: the texts that the user has not filled in are undefined.
  const texts = { label: "new.csv", origin: undefined, author: "A", method: undefined, license: "" };
  const window = { options, ...texts, columns, packaged: true, datasetId: undefined, expectedRevision: undefined };
  const first = await ws.call(commit, { ...(await token()), ...window }, { requestId: "first" });
  const { datasetId, digest, schemaDigest, createdAt, ...record } = first;
  assert.deepEqual(record, {
    revision: 1,
    bytes: 15,
    columns,
    options,
    packaged: true,
    label: "new.csv",
    author: "A",
    method: "",
    license: "",
    source: "",
    rowCount: 2,
    validated: true,
  });
  /** Imports the file with another content, and shows these fields of the new revision. */
  let content = 0;
  const next = async (params: object, ...names: string[]) => {
    fs.writeFileSync(file, `x;y\n${++content};4\n`);
    const answer = await ws.call(commit, { ...(await token()), options, columns, ...params });
    return names.map(name => answer[name]);
  };
  const second = { datasetId, expectedRevision: 1 };
  assert.deepEqual(await next({ ...second, label: "" }, "revision", "label"), [2, datasetId]);
  const nothing = { packaged: null, datasetId: null, expectedRevision: null, label: null, origin: null };
  assert.deepEqual(await next(nothing, "revision", "packaged", "source"), [1, true, ""]);
  // An empty request ID is none, so the second import is not a repeat of the first.
  for (const requestId of ["", "", null]) assert.deepEqual(await next({ requestId }, "revision"), [1]);
  // Each of these would be kept in another form than the client meant, and the journal has it for good.
  const count = project.events.length;
  for (const params of [
    { packaged: "false" },
    { Packaged: false },
    { licence: "MIT" },
    { label: 5 },
    { author: { name: "A" } },
    { datasetId: 5 },
    { options: { ...options, later: 1 } },
  ])
    await check(ws, commit, [[JSON.stringify(params), { ...(await token()), options, columns, ...params }, refused]]);
  assert.equal(project.events.length, count);
  assert.equal((await next({ packaged: false }, "packaged"))[0], false);
});

test("dataset.* and data.operation.*: which dataset and which operation", async t => {
  const { ipc, ws, ref, source, observations, base } = await fixture(t);
  await check(
    ws,
    "dataset.list",
    [["the window", {}, 1], ["no params", undefined, 1], ["unknown fields", { later: 1 }, 1], ...noObject(refused)],
    answer => answer.length,
  );
  await check(
    ws,
    "dataset.history",
    [
      ["the window", { datasetId: "d" }, 1],
      ["an unknown one", { datasetId: "none" }, 0],
      ["empty", { datasetId: "" }, 0],
      ["none", {}, refused],
      ["a list", { datasetId: ["d"] }, refused],
    ],
    answer => answer.length,
  );
  for (const method of ["dataset.get", "table.describe", "dataset.verify"]) {
    await check(ws, method, [
      ["the window", { source }, "ok"],
      ["the whole entry of a list", { source: ref }, "ok"],
      ["the table of a result", { source: observations }, "ok"],
      ["empty fields of the other kind", { source: { ...source, attemptId: "", artifactId: null } }, "ok"],
      ["unknown fields", { source, later: 1 }, "ok"],
      ["both kinds", { source: { ...source, attemptId: "R1" } }, refused],
      ["another digest", { source: { ...source, digest: "x" } }, refused],
      ["no digest", { source: { ...source, digest: undefined } }, refused],
      ["the fields without a source", source, refused],
      ["no source", {}, refused],
      ["a list", { source: [source] }, refused],
      ...noObject(refused),
    ]);
  }
  const file = path.join(base, "in.csv");
  fs.writeFileSync(file, CSV);
  await check(ipc, "dataset.relink", [
    ["a packaged dataset", { source, file }, refused],
    ["no file", { source }, refused],
    ["no source", { file }, refused],
  ]);
  await check(ws, "dataset.relink", [["not from this computer", { source, file }, "UNAUTHORIZED"]]);
  await check(ws, "data.export", [["not from this computer", { source, dest: file + ".x" }, "UNAUTHORIZED"]]);

  const named: Outcome[] = [
    ["the window, by token", { token: "mine" }, "failed"],
    ["the window, by ID", { id: "1" }, "failed"],
    ["null for the other name", { id: null, token: "mine" }, "failed"],
  ];
  const unnamed = (later: unknown): Outcome[] => [
    ["no name", {}, later],
    ["no params", undefined, later],
    ["nulls", { id: null, token: null }, later],
    ["empty names", { id: "", token: "" }, later],
  ];
  const wrong = (later: unknown): Outcome[] => [
    ["a token in a list", { token: ["mine"] }, refused],
    ["a misspelled token", { tokn: "mine" }, later],
    ...noObject(refused),
  ];
  await ipc.refused("dataset.verify", { source: { datasetId: "none" } });
  const state = (answer: RpcResult) => answer.state;
  await check(ws, "data.operation.get", [...named, ...unnamed("failed"), ...wrong("failed")], state);
  for (const method of ["data.operation.cancel", "comparison.cancel"])
    await check(ws, method, [...named, ...unnamed(refused), ...wrong(refused)], state);
});

test("data.operation.cancel and comparison.cancel: what they stop", async t => {
  const { ws, source, project } = await fixture(t);
  /** Without a name, or with one of another operation, nothing is stopped. ID stands for the one of the operation. */
  const rows: [object | undefined, string][] = [
    [{ token: "mine" }, "cancelled"],
    [{ id: "ID" }, "cancelled"],
    [{ id: "ID", token: "mine" }, "cancelled"],
    [{ id: "ID", token: "" }, "cancelled"],
    [{ id: "another" }, "done"],
    [{ token: "another" }, "done"],
    [{ id: "another", token: "mine" }, "done"],
    [{ id: "ID", token: "another" }, "done"],
    [{}, "done"],
    [undefined, "done"],
    [{ id: "", token: null }, "done"],
    // Each of these would stop an operation that it does not name.
    [{ operationId: "another" }, "done"],
    [{ Token: "another" }, "done"],
    [{ id: 0 }, "done"],
  ];
  for (const method of ["data.operation.cancel", "comparison.cancel"])
    for (const [params, expected] of rows) {
      const running = ws.call("table.statistics", { source, operationKey: "mine" }).then(
        () => "done",
        () => "cancelled",
      );
      const { id, state } = await ws.call("data.operation.get");
      assert.equal(state, "running");
      const named = params && "id" in params && params.id === "ID" ? { ...params, id } : params;
      await ws.call(method, named).catch(() => {});
      assert.equal(await running, expected, `${method} ${JSON.stringify(params)}`);
    }
  assert.equal(project.events.length, 4);
});

/** Two quantities, a figure and a table in one project, as the window names them. */
async function comparisonFixture(t: TestContext) {
  let refs = {} as Record<"A" | "B" | "F" | "d" | "e", Record<string, unknown>>;
  const host = await dataHost(t, (project: Project) => {
    const artifacts: TypedArtifactRef[] = [
      quantity(project, "A", 1, "period"),
      quantity(project, "B", 2),
      figure(project, "F", [1, 2], [2, 4]),
    ];
    const { A, B, F } = seedResult(project, "R1", artifacts);
    const xy = COLUMNS.slice(0, 2);
    const d = seedDataset(project, "d", xy, "x,y\n1,2\n2,4\n");
    const e = seedDataset(project, "e", xy, "x,y\n1,2\n2,5\n3,6\n");
    refs = { A, B, F, d, e };
  });
  t.mock.method(ScienceWorkerClient.prototype, "call", async () => ({ items: [{ delta: 1, unitsCompatible: true }] }));
  const labelled = Object.fromEntries(Object.entries(refs).map(([k, ref]) => [k, { ...ref, label: k }]));
  return { ...host, refs: labelled as unknown as typeof refs };
}
/** The mapping as the window sends it. */
const MAPPING = {
  keys: [["x", "x"]],
  time: null,
  columns: [["y", "y"]],
  manual: {},
  atol: 0,
  rtol: 0,
  seconds: 0,
  offsetSeconds: 0,
  reuse: false,
  zones: { a: 0, b: 0 },
};

test("graph.compare.v2, comparison.prepare and comparison.resolve: refs, query and confirmed", async t => {
  const { ws, refs, project } = await comparisonFixture(t);
  const { A, B, F, d, e } = refs;
  const pair = { refs: [d, e] };
  const mapped = (more: object) => ({ ...pair, query: { ...MAPPING, ...more } });
  const axes = { seriesId: "data", x: "x", y: "y", confirmAxes: true };
  /** Why there is no comparison, or the rows that differ. */
  const show = (report: RpcResult) =>
    report.reason ?? (report.table ? (report.table.counts.changed ?? 0) : report.quantity ? "quantity" : "none");
  for (const method of ["graph.compare.v2", "comparison.prepare", "comparison.resolve"]) {
    await check(
      ws,
      method,
      [
        ["the window, before a mapping", { ...pair, query: undefined, confirmed: false, operationKey: "k" }, "none"],
        ["the window, a mapping", { ...mapped({}), confirmed: false, operationKey: "k" }, 1],
        ["the window, taken back", { ...pair, query: null, confirmed: false }, "none"],
        ["the window, two quantities", { refs: [A, B], confirmed: true }, "quantity"],
        ["the window, not confirmed", { refs: [A, B], confirmed: false }, "confirm_semantics"],
        // The CLI: a file with a whole report, or only what is needed.
        ["the CLI, a saved report", { schema: "x", ownerProjectId: "x", sequence: [1], ...mapped({}) }, 1],
        ["the CLI, the least", { ...pair, query: { keys: [["x", "x"]] } }, 1],
        ["numbers as text", mapped({ atol: "2" }), 0],
        ["a pair by hand", mapped({ manual: { "1": 1 } }), refused],
        ["a pair by hand that is no number", mapped({ manual: { "1": null } }), refused],
        ["a figure and a table", { refs: [F, d], query: axes }, 0],
        ["no refs", {}, refused],
        ["refs that are null", { refs: null }, refused],
        ["one ref", { refs: [d] }, refused],
        ["a ref that is null", { refs: [d, null] }, refused],
        ["a ref that is a text", { refs: [d, "e"] }, refused],
        ["a ref without a project", { refs: [d, { ...e, projectId: undefined }] }, refused],
        ["a ref of both kinds", { refs: [d, { ...e, attemptId: "R1" }] }, refused],
        ["no key", mapped({ keys: [] }), refused],
        ["a key that is no pair", mapped({ keys: ["x"] }), refused],
        ["an unknown column", mapped({ keys: [["z", "x"]] }), refused],
        ["a tolerance below 0", mapped({ atol: -1 }), refused],
        ["a tolerance that is null", mapped({ atol: null }), refused],
        ["an empty mapping", { ...pair, query: {} }, refused],
        ["params that are a text", "x", refused],
        ["a misspelled zone", mapped({ zones: { A: 0 } }), refused],
        // Each of these would compare something else than the client meant.
        ["a query that is empty text", { ...pair, query: "" }, refused],
        ["confirmed as text", { refs: [A, B], confirmed: "false" }, refused],
        ["a misspelled tolerance", mapped({ atoll: 2 }), refused],
        ["another tolerance name", mapped({ absTol: 2 }), refused],
        ["a key as text of two letters", mapped({ keys: ["xx"] }), refused],
      ],
      show,
    );
  }
  // The report says what was sent.
  const query = { ...MAPPING, atol: "2" };
  const report = await ws.call("graph.compare.v2", { ...pair, query });
  assert.deepEqual([report.refs, report.query], [[d, e], query]);
  assert.equal(project.events.length, 5);
});

test("comparison.page, release and export: which table, which page", async t => {
  const { ipc, ws, refs, base } = await comparisonFixture(t);
  const query = { keys: [["x", "x"]] };
  const { table } = await ws.call("graph.compare.v2", { refs: [refs.d, refs.e], query });
  const { token } = table;
  await check(
    ws,
    "comparison.page",
    [
      ["the window", { token, offset: 1 }, 1],
      ["no offset", { token }, 2],
      ["null offset", { token, offset: null }, 2],
      ["an offset as text", { token, offset: "1" }, refused],
      ["half a row", { token, offset: 0.5 }, refused],
      ["below 0", { token, offset: -1 }, refused],
      ["no token", {}, refused],
      ["a token in a list", { token: [token] }, refused],
      ["unknown fields", { token, later: 1 }, 2],
      ...noObject(refused),
    ],
    rows => rows.length,
  );
  const dest = path.join(base, "differences.csv");
  await check(ws, "comparison.export", [["not from this computer", { token, dest }, "UNAUTHORIZED"]]);
  await check(ipc, "comparison.export", [
    ["no file", { token }, refused],
    ["a file that is no text", { token, dest: 5 }, refused],
    ["empty file", { token, dest: "" }, refused],
    ["an unknown table", { token: "none", dest }, refused],
    ["the window, the CLI", { token, dest }, "ok"],
    ["not safe", { token, dest: dest + "2", safe: false }, "ok"],
    ["null counts as left out", { token, dest: dest + "3", safe: null }, "ok"],
    ["safe as text", { token, dest: dest + "4", safe: "false" }, refused],
  ]);
  await check(
    ws,
    "comparison.release",
    [
      ["an unknown table", { token: "none" }, true],
      ["no token", {}, refused],
      ["a token in a list", { token: [token] }, refused],
      ["the window, the CLI", { token }, true],
      ["a second time", { token }, true],
    ],
    answer => answer,
  );
});

test("comparison.snapshot.*: what is kept, and which snapshot", async t => {
  const { ws, refs, project, projectId } = await comparisonFixture(t);
  const { A, B, d, e } = refs;
  const create = "comparison.snapshot.create";
  const query = { ...MAPPING };
  const wrongRef = (more: object) => ({ refs: [d, { ...e, ...more }], query });
  await check(
    ws,
    create,
    [
      ["no refs", { query }, refused],
      ["one ref", { refs: [d], query }, refused],
      ["a ref without a kind", wrongRef({ kind: undefined }), refused],
      ["a ref with a short digest", wrongRef({ digest: "x" }), refused],
      ["confirmed as text", { refs: [A, B], confirmed: "true" }, refused],
      ["confirmed null", { refs: [A, B], confirmed: null }, refused],
      ["a query that is a text", { refs: [d, e], query: "x" }, refused],
      ["an unknown field", { refs: [d, e], query, later: 1 }, refused],
      ["a ref of both kinds", { refs: [d, { ...e, attemptId: "R1" }], query }, refused],
      ["a misspelled tolerance", { refs: [d, e], query: { ...query, atoll: 2 } }, refused],
      ["params that are a text", "x", refused],
    ],
    undefined,
    { requestId: "bad" },
  );
  await check(ws, create, [["no request ID", { refs: [d, e], query }, refused]]);
  assert.equal(project.events.length, 5);
  /** The digest of the command, which a repeat must have too. */
  const command = (requestId: string) =>
    (project.events.find(ev => ev.requestId === requestId)!.data.data as { commandDigest: string }).commandDigest;
  const window = await ws.call(create, { refs: [d, e], query, confirmed: false }, { requestId: "tables" });
  assert.deepEqual([window.report.refs, window.report.query], [[d, e], query]);
  const named = { refs: [d, e], query, confirmed: false, projectId };
  assert.deepEqual(await ws.call(create, named, { requestId: "tables" }), window, "the project in the params");
  const quantities = { refs: [A, B], query: null, confirmed: true };
  const kept = await ws.call(create, quantities, { requestId: "quantities" });
  await ws.call(create, { refs: [A, B], confirmed: true, query: {} }, { requestId: "empty" });
  await ws.call(create, { refs: [B, A], confirmed: true }, { requestId: "none" });
  const digests = {
    tables: { refs: [d, e], query, confirmed: false },
    quantities,
    empty: { refs: [A, B], confirmed: true, query: {} },
    none: { refs: [B, A], confirmed: true },
  };
  for (const [requestId, input] of Object.entries(digests))
    assert.equal(command(requestId), digest(canonical(input)), requestId);
  // The window makes a new one from the refs and the query of the old one.
  const { report } = await ws.call("comparison.snapshot.get", { snapshotId: window.snapshotId });
  const again = { refs: report.refs, query: report.query, confirmed: report.confirmed };
  assert.deepEqual(await ws.call(create, again, { requestId: "tables" }), window);
  await check(ws, create, [["the ID of another request", { refs: [A, B] }, "REQUEST_ID_REUSED"]], undefined, {
    requestId: "tables",
  });
  const { snapshotId } = kept;
  for (const method of ["get", "verify", "sources"].map(end => "comparison.snapshot." + end))
    await check(ws, method, [
      ["the window", { snapshotId }, "ok"],
      ["an unknown one", { snapshotId: "0".repeat(64) }, "ARTIFACT_NOT_FOUND"],
      ["no digest", { snapshotId: "x" }, refused],
      ["none", {}, refused],
      ["a list", { snapshotId: [snapshotId] }, refused],
      ["an unknown field", { snapshotId, later: 1 }, "ok"],
      ["the project in the params", { snapshotId, projectId }, "ok"],
    ]);
  await check(
    ws,
    "comparison.snapshot.list",
    [
      ["the window", {}, 4],
      ["unknown fields", { later: 1 }, 4],
      ["params that are a text", "x", refused],
    ],
    answer => answer.length,
  );
});

test("plot.convertAxes: the units of two axes", async t => {
  const { ws } = await dataHost(t);
  const units: unknown[] = [];
  t.mock.method(
    ScienceWorkerClient.prototype,
    "call",
    async (_: string, { pairs }: { pairs: { unit: string }[][] }) => {
      units.push([pairs[0][0].unit, pairs[0][1].unit, pairs[2][0].unit, pairs[2][1].unit]);
      return { items: Array(4).fill({ unitsCompatible: false }) };
    },
  );
  const axis = (unit: unknown) => ({ label: "x", semanticId: "x", unit });
  const left = { xAxis: axis("s"), yAxis: axis("m") };
  await check(
    ws,
    "plot.convertAxes",
    [
      ["the window", { left, right: { xAxis: axis("ms"), yAxis: axis("km") } }, null],
      ["a number", { left, right: { xAxis: axis(1), yAxis: axis("km") } }, null],
      ["no right side", { left }, refused],
      ["no y axis", { left, right: { xAxis: axis("s") } }, refused],
      ["no params", undefined, refused],
      // The worker would be asked for the unit "undefined" or "m,s".
      ["no unit", { left, right: { xAxis: axis(undefined), yAxis: axis("km") } }, refused],
      ["a unit in a list", { left, right: { xAxis: axis(["m", "s"]), yAxis: axis("km") } }, refused],
    ],
    answer => answer,
  );
  assert.deepEqual(units, [
    ["s", "ms", "m", "km"],
    ["s", "1", "m", "km"],
  ]);
});
