// @story US-084
// What the comparison of two resources must keep (R3, #63): `comparison.*` and
// `graph.compare.v2`. What it refuses and in which order, what the report says, which client may write a file, when a
// snapshot is answered from the journal, and that its table is given back in every case. How two tables are compared is in
// table-comparison.test.ts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { hasActiveData, prepareComparison } from "../apps/server/src/data.ts";
import { refreshComparisonSide, snapshotEvidence } from "../apps/server/src/paper.ts";
import type { ServiceError } from "../packages/contracts/src/index.ts";
import { ScienceWorkerClient } from "../packages/science/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { dataHost, figure, quantity, seedDataset, seedResult, table } from "./data-fixture.ts";

type Ref = ReturnType<typeof seedDataset> | ReturnType<typeof seedResult>[string];

const BUILD = ["graph.compare.v2", "comparison.prepare", "comparison.resolve"];
const TY = [
  { id: "t", unit: "s", semanticId: "time" },
  { id: "y", unit: "m" },
];
const closed = { projectId: "closed" };
const selectTwo = ["INVALID_REQUEST", "Select two resources"];

/** A table of `t` and `y = factor * t`. */
const csv = (rows: number, factor = 1) =>
  "t,y\n" + Array.from({ length: rows }, (_, i) => `${i},${i * factor}\n`).join("");

/**
 * A host with two open projects. The first one, which owns the comparisons, has the results R (quantities `T`, `S` with a
 * meaning, `none` without a value, and the figure `F`) and BAD (a failed check), and the datasets `d` and `long`; the
 * second one the result R and the dataset `d` with other values.
 */
async function comparisonHost(t: TestContext) {
  const refs = {} as Record<"T" | "S" | "none" | "F" | "bad" | "d" | "long" | "T2" | "S2" | "d2" | "long2", Ref>;
  const ROWS = 20000;
  const host = await dataHost(t, p => {
    const { T, S, none, F } = seedResult(p, "R", [
      quantity(p, "T", 3),
      quantity(p, "S", 5, "period"),
      quantity(p, "none", null, "period"),
      figure(p, "F", [0, 1, 2], [0, 1, 5]),
    ]);
    const bad = seedResult(p, "BAD", [quantity(p, "T", 4, "period")], false).T;
    const string = { id: "name", type: "string" as const };
    const d = seedDataset(p, "d", [...TY, string], "t,y,name\n0,0,a\n1,1,b\n2,2,c\n");
    Object.assign(refs, { T, S, none, F, bad, d, long: seedDataset(p, "long", TY, csv(ROWS)) });
  });
  const other = path.join(host.base, "other");
  const p = new Project(other);
  const { T, S } = seedResult(p, "R", [quantity(p, "T", 6), quantity(p, "S", 10, "period")]);
  Object.assign(refs, {
    T2: T,
    S2: S,
    d2: seedDataset(p, "d", TY, "t,y\n0,0\n1,3\n"),
    long2: seedDataset(p, "long", TY, csv(ROWS, 2)),
  });
  p.close();
  await host.send("host.projects.open", { root: other });
  const second = host.server.openProject(other).project;
  /** The databases of the comparisons that nobody has given back. */
  const tables = () => fs.readdirSync(host.project.dir).filter(name => name.startsWith("diff-"));
  return { ...host, refs, other, second, tables };
}

/** Waits until the project works on `request`, or the request has ended. */
async function active(project: Project, request: Promise<unknown>) {
  let ended = false;
  const end = () => (ended = true);
  request.then(end, end);
  while (!ended && !hasActiveData(project)) await new Promise(resolve => setImmediate(resolve));
}

/** Answers `quantity.compare` instead of the science worker, and keeps what it was asked. */
function answerQuantity(t: TestContext, answer: () => unknown = () => ({ delta: 1, unitsCompatible: true })) {
  const calls: unknown[][] = [];
  t.mock.method(ScienceWorkerClient.prototype, "call", (...args: unknown[]) => {
    calls.push(args);
    return Promise.resolve()
      .then(answer)
      .then(item => ({ items: [item, "not this one"] }));
  });
  return calls;
}

test("a comparison: what is refused, in which order, and nothing is written", async t => {
  const { ipc, ws, refs, root, project, second, written } = await comparisonHost(t);
  const calls = answerQuantity(t);
  const { T, S, F, d, T2, d2 } = refs;
  const notOpen = ["PROJECT_NOT_OPEN", "Project is not open in host: closed"];
  const byFolder = ["PROJECT_MISMATCH", "Use project ID"];
  const changed = ["ARTIFACT_NOT_FOUND", "Resource changed"];
  const otherSchema = ["INVALID_REQUEST", "Dataset schema mismatch"];
  const same = ["INVALID_REQUEST", "Select distinct resources"];
  const unknownTable = ["INVALID_REQUEST", "Unknown dataset revision"];
  const zero = "0".repeat(64);
  const rows: [label: string, params: object, expected: string[]][] = [
    ["no refs", {}, selectTwo],
    ["refs that are no list", { refs: { length: 2 } }, selectTwo],
    ["one", { refs: [T] }, selectTwo],
    ["three", { refs: [T, S, F] }, selectTwo],
    ["a closed project", { refs: [T, { ...T2, ...closed }] }, notOpen],
    ["a project by its folder", { refs: [{ ...T, projectId: root }, T2] }, byFolder],
    [
      "the first ref first",
      {
        refs: [
          { ...T, projectId: root },
          { ...T2, ...closed },
        ],
      },
      byFolder,
    ],
    [
      "the projects before the resources",
      {
        refs: [
          { ...T, digest: zero },
          { ...T2, projectId: root },
        ],
      },
      byFolder,
    ],
    ["another digest", { refs: [{ ...T, digest: zero }, S] }, changed],
    ["another input revision", { refs: [T, { ...S, inputRevision: zero }] }, changed],
    ["an unknown artifact", { refs: [T, { ...S, artifactId: "U" }] }, changed],
    ["an unknown attempt", { refs: [T, { ...S, attemptId: "U" }] }, changed],
    ["a resource of the other project", { refs: [T, { ...T2, projectId: T.projectId }] }, changed],
    [
      "the results before the datasets",
      {
        refs: [
          { ...d, revision: 9 },
          { ...S, digest: zero },
        ],
      },
      changed,
    ],
    ["an unknown dataset", { refs: [T, { ...d, revision: 9 }] }, unknownTable],
    ["a dataset of the other project", { refs: [T, { ...d2, projectId: T.projectId }] }, unknownTable],
    ["another schema", { refs: [{ ...d, schemaDigest: zero }, T] }, otherSchema],
    ["the same result twice", { refs: [T, { ...T, label: "x" }] }, same],
    ["the same dataset twice", { refs: [d, { ...d, label: "x" }] }, same],
  ];
  const before = [written(), written(second)];
  for (const { name, refused } of [ipc, ws]) {
    for (const method of BUILD) {
      for (const [label, params, expected] of rows)
        assert.deepEqual(await refused(method, params), expected, `${method} ${name}: ${label}`);
      assert.equal((await refused(method, { refs: [T, S] }, closed))[0], "PROJECT_NOT_OPEN");
    }
  }
  // comparison.snapshot.create checks its params as a whole, and before it looks at the request ID.
  const create = "comparison.snapshot.create";
  const meta = { requestId: "snap" };
  assert.equal((await ws.refused(create, { refs: 1 }, { ...closed, ...meta }))[0], "PROJECT_NOT_OPEN");
  for (const params of [{}, { refs: [T] }]) assert.deepEqual(await ws.refused(create, params), selectTwo);
  assert.deepEqual(await ws.refused(create, { refs: [T, T2], more: 1 }), ["INVALID_REQUEST", "Unknown field: more"]);
  assert.deepEqual(await ws.refused(create, { refs: [T, T] }), ["INVALID_REQUEST", "Snapshot requires requestId"]);
  for (const [label, params, expected] of rows.slice(4))
    assert.deepEqual(await ws.refused(create, params, meta), expected, `${create}: ${label}`);
  // The seeded dataset and the quantity have nothing in common, so there is no comparison to keep.
  assert.deepEqual(await ipc.refused(create, { refs: [T, d] }, meta), [
    "INVALID_REQUEST",
    "A compatible numerical comparison is required",
  ]);
  assert.deepEqual([written(), written(second)], before);
  assert.equal(calls.length, 0);
  assert.equal(
    project.events.some(e => e.requestId === "snap"),
    false,
  );
});

test("a comparison of two quantities: the report, and when the science worker is asked", async t => {
  const { ipc, ws, refs, project, second } = await comparisonHost(t);
  const { T, S, none, bad, F, d, T2, S2, d2 } = refs;
  let answer: () => unknown = () => ({ delta: 5, unitsCompatible: true });
  const calls = answerQuantity(t, () => answer());
  const status = (p: Project, id: string) => p.compare(id, id).left;
  const artifact = (p: Project, id: string) => p.results.get("R")!.artifacts.find(a => a.artifactId === id);
  const report = {
    schema: "adept.comparison.v2",
    ownerProjectId: project.projectId,
    sequence: [project.events.length, second.events.length],
    statuses: [status(project, "R"), status(second, "R")],
    allowed: true,
  };
  const json = (value: unknown) => JSON.parse(JSON.stringify(value));
  const asked = (a: unknown, b: unknown) => json(["quantity.compare", { pairs: [[a, b]] }]);
  for (const method of BUILD) {
    for (const { name, call } of [ipc, ws]) {
      const label = `${method} ${name}`;
      const compare = (one: Ref, two: Ref, more = {}) => call(method, { refs: [one, two], ...more });
      // The same meaning needs no confirmation.
      assert.deepEqual(await compare(S, S2), json({ ...report, refs: [S, S2], quantity: answer() }), label);
      assert.deepEqual(json(calls.splice(0)), [asked(artifact(project, "S"), artifact(second, "S"))], label);
      assert.equal((await compare(T, T2)).reason, "confirm_semantics", label);
      assert.equal((await compare(T, S2)).reason, "confirm_semantics", label);
      assert.equal((await compare(T, S)).reason, "confirm_semantics", "two quantities of one result are distinct");
      assert.equal((await compare(none, S2, { confirmed: true })).reason, "missing_value", label);
      const failed = await compare(bad, S2, { confirmed: true });
      assert.deepEqual([failed.allowed, failed.reason, failed.quantity], [false, "failed_checks", undefined], label);
      assert.deepEqual(calls, [], label);
      assert.deepEqual((await compare(T, T2, { confirmed: true })).quantity, answer(), label);
      assert.deepEqual(json(calls.splice(0)), [asked(artifact(project, "T"), artifact(second, "T"))], label);
      // Two kinds, or two tables without a query: only what is known about the two sides.
      for (const [one, two, statuses] of [
        [d2, T, [null, report.statuses[0]]],
        [F, d, [report.statuses[0], null]],
        [d, d2, [null, null]],
      ] as const) {
        const { sequence, ...rest } = await compare(one, two);
        const { sequence: _, ...expected } = report;
        assert.deepEqual(rest, json({ ...expected, refs: [one, two], statuses }), label);
        assert.equal(sequence.length, 2);
      }
      assert.deepEqual(calls, [], label);
    }
  }
  answer = () => {
    throw new Error("No Python");
  };
  assert.deepEqual(await ws.refused("comparison.resolve", { refs: [S, S2] }), ["SERVICE_ERROR", "No Python"]);
});

test("a ref that names a result and a dataset is refused, so the checks of what is read always count", async t => {
  let failed = {} as Ref;
  let passed = {} as Ref;
  let plot = {} as Ref;
  let dataset = {} as Ref;
  let revision = {} as Ref;
  const { ipc, ws, project, written } = await dataHost(t, p => {
    failed = seedResult(p, "BAD", [table(p, "rows", TY, "t,y\n0,0\n1,5\n")], false).rows;
    ({ rows: passed, F: plot } = seedResult(p, "GOOD", [
      table(p, "rows", TY, "t,y\n0,0\n1,1\n"),
      figure(p, "F", [0, 1], [0, 1]),
    ]));
    dataset = seedDataset(p, "d", TY, "t,y\n0,0\n1,2\n");
    revision = seedDataset(p, "d", TY, "t,y\n0,0\n1,3\n");
  });
  const query = { keys: [["t", "t"]], columns: [["y", "y"]] };
  const both = ["INVALID_REQUEST", "Name a result or a dataset, not both"];
  const before = written();
  for (const { name, call, refused } of [ipc, ws]) {
    for (const method of BUILD) {
      const label = `${method} ${name}`;
      const compare = (one: object, two: object) => call(method, { refs: [one, two], query });
      const blocked = (report: { allowed: boolean; reason?: string; table?: object }) =>
        assert.deepEqual([report.allowed, report.reason, report.table], [false, "failed_checks", undefined], label);
      blocked(await compare(failed, dataset));
      blocked(await compare(dataset, failed));
      for (const ref of [
        { ...failed, datasetId: "x" },
        { ...passed, datasetId: "x" },
        { ...failed, ...dataset },
        { ...dataset, attemptId: "x" },
      ])
        for (const refs of [
          [ref, dataset],
          [passed, ref],
        ])
          assert.deepEqual(await refused(method, { refs, query }), both, label);
      // A field without a value names nothing.
      for (const datasetId of [null, ""]) blocked(await compare({ ...failed, datasetId }, dataset));
      const report = await compare({ ...dataset, attemptId: null }, passed);
      assert.deepEqual([report.allowed, report.statuses[0], report.table.counts.matched], [true, null, 2], label);
      await call("comparison.release", { token: report.table.token });
      const revisions = await compare(dataset, revision);
      assert.deepEqual([revisions.allowed, revisions.table.counts.matched], [true, 2], "two revisions are distinct");
      await call("comparison.release", { token: revisions.table.token });
    }
    // The methods that read one table have the same rule.
    for (const method of ["dataset.get", "table.query", "dataset.verify", "science.calibration.run"])
      assert.deepEqual(await refused(method, { source: { ...failed, datasetId: "x" } }), both, `${method} ${name}`);
  }
  assert.equal(written().events, before.events);
  const axes = { seriesId: "data", x: "t", y: "y", confirmAxes: true };
  const direct = { refs: [{ ...plot, datasetId: "x" }, dataset], query: axes };
  await assert.rejects(prepareComparison(project, [project, project], direct), { message: both[1] });

  // A snapshot has the same rule, although its schema drops the fields that it does not know.
  const create = "comparison.snapshot.create";
  for (const refs of [
    [{ ...failed, datasetId: "x" }, dataset],
    [passed, { ...dataset, attemptId: "x" }],
  ])
    assert.deepEqual(await ws.refused(create, { refs, query }, { requestId: "bad" }), both);
  assert.equal(project.events.length, before.events);
  const nothing = {
    refs: [
      { ...passed, datasetId: null },
      { ...dataset, attemptId: "" },
    ],
    query,
  };
  const { report } = await ws.call(create, nothing, { requestId: "good" });
  assert.deepEqual(report.refs, [passed, dataset]);
  const figures = await ws.call(create, { refs: [dataset, plot], query: axes }, { requestId: "figure" });
  assert.deepEqual(figures.report.refs, [dataset, plot]);
  assert.deepEqual(report.statuses, [JSON.parse(JSON.stringify(project.compare("GOOD", "GOOD").left)), null]);
});

test("a comparison of a figure and a table: the axes are checked, and the query follows the order of the refs", async t => {
  const { ipc, ws, refs, project, tables } = await comparisonHost(t);
  const { F, d, d2, bad } = refs;
  const query = { seriesId: "data", x: "t", y: "y", confirmAxes: true };
  const confirm = "Confirm numeric axes and select a series";
  const incompatible = "Incompatible axis or column";
  const rows: [query: object, message: string][] = [
    [{}, confirm],
    [{ ...query, seriesId: "" }, confirm],
    [{ ...query, confirmAxes: false }, confirm],
    [{ ...query, x: "y" }, confirm],
    [{ ...query, x: "none" }, incompatible],
    [{ ...query, y: "name" }, incompatible],
    // The column `t` is a time, and the axis is a position.
    [{ ...query, x: "y", y: "t" }, incompatible],
  ];
  for (const [bad, message] of rows)
    for (const pair of [
      [F, d],
      [d, F],
    ])
      assert.deepEqual(await ws.refused("comparison.prepare", { refs: pair, query: bad }), [
        "INVALID_REQUEST",
        message,
      ]);
  assert.deepEqual(tables(), []);

  const artifact = project.results.get("R")!.artifacts.find(a => a.artifactId === "F")!;
  assert.ok(artifact.kind === "figure");
  for (const [refs, keys, columns] of [
    [
      [F, d],
      ["x", "t"],
      ["y", "y"],
    ],
    [
      [d2, F],
      ["t", "x"],
      ["y", "y"],
    ],
  ]) {
    const report = await ipc.call("comparison.prepare", { refs, query: { ...query, atol: 9 } });
    assert.deepEqual(report.query, { ...query, keys: [keys], columns: [columns] });
    assert.equal(report.seriesDigest, artifact.seriesDigest);
    assert.deepEqual(report.axes, [artifact.xAxis, artifact.yAxis]);
    assert.equal(report.table.counts.matched, refs[0] === F ? 3 : 2);
    assert.deepEqual(tables(), [`diff-${report.table.token}.sqlite`]);
    await ipc.call("comparison.release", { token: report.table.token });
  }
  // Another kind has no table, whatever the query says; a failed check comes first.
  assert.equal((await ws.call("comparison.prepare", { refs: [F, bad], query })).table, undefined);
});

test("two tables: the prepared comparison is read by both clients, written by the local one, and given back", async t => {
  const { ipc, ws, refs, base, tables } = await comparisonHost(t);
  const query = { keys: [["t", "t"]], columns: [["y", "y"]] };
  const dest = path.join(base, "differences.csv");
  const report = await ws.call("comparison.prepare", { refs: [refs.long, refs.long2], query });
  const [a, b] = report.columns;
  assert.deepEqual([a.length, b.length, report.query], [2, 2, query]);
  const { token, counts, rows } = report.table;
  assert.equal(counts.matched, 20000);
  assert.equal(rows.length, 100);
  assert.deepEqual(tables(), [`diff-${token}.sqlite`]);
  for (const { name, call, refused } of [ipc, ws]) {
    assert.deepEqual(await call("comparison.page", { token }), rows, name);
    assert.deepEqual(await call("comparison.page", { token, offset: 1 }).then(page => page[0]), rows[1], name);
    assert.deepEqual(
      await refused("comparison.page", { token, offset: -1 }),
      ["INVALID_REQUEST", "Invalid page"],
      name,
    );
    assert.deepEqual(
      await refused("comparison.page", { token: "none" }),
      ["INVALID_REQUEST", "Expired comparison"],
      name,
    );
  }
  assert.deepEqual(await ws.refused("comparison.export", { token, dest }), ["UNAUTHORIZED", "Local output required"]);
  assert.equal(fs.existsSync(dest), false);
  assert.equal(await ipc.call("comparison.export", { token, dest }), true);
  assert.equal(fs.readFileSync(dest, "utf8").trim().split("\n").length, 20000); // the header, and all rows but t = 0

  // A file of the user is never replaced, also if it comes while the export works, and in a folder without hard links.
  const inTheWay = ["INVALID_REQUEST", "File exists: differences.csv"];
  const table = fs.readFileSync(dest, "utf8");
  const folder = () => fs.readdirSync(base).filter(name => name.startsWith("differences"));
  fs.writeFileSync(dest, "of the user");
  assert.deepEqual(await ipc.refused("comparison.export", { token, dest }), inTheWay);
  // The window shows its own text for these details, as for the export of a dataset.
  await assert.rejects(ipc.call("comparison.export", { token, dest }), ({ failure }: ServiceError) => {
    assert.deepEqual(failure.details, { fileProblem: "exists", file: "differences.csv" });
    return true;
  });
  assert.deepEqual([fs.readFileSync(dest, "utf8"), folder()], ["of the user", ["differences.csv"]]);
  const { link } = fs.promises;
  for (const links of [true, false]) {
    let late = true;
    const mock = t.mock.method(fs.promises, "link", async (from: string, to: string) => {
      if (late) fs.writeFileSync(dest, "of the user");
      late = false;
      if (!links) throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
      return link(from, to);
    });
    fs.rmSync(dest);
    assert.deepEqual(await ipc.refused("comparison.export", { token, dest }), inTheWay, `links: ${links}`);
    assert.deepEqual([fs.readFileSync(dest, "utf8"), folder()], ["of the user", ["differences.csv"]]);
    fs.rmSync(dest);
    assert.equal(await ipc.call("comparison.export", { token, dest }), true, `links: ${links}`);
    assert.deepEqual([fs.readFileSync(dest, "utf8") === table, folder()], [true, ["differences.csv"]]);
    mock.mock.restore();
  }

  // comparison.cancel is data.operation.cancel: it names what has run last.
  const last = await ws.call("data.operation.get");
  assert.deepEqual([last.state, await ipc.call("comparison.cancel", { token })], ["done", last]);
  assert.equal(await ws.call("comparison.release", { token }), true);
  assert.deepEqual(tables(), []);
  assert.deepEqual(await ipc.refused("comparison.page", { token }), ["INVALID_REQUEST", "Expired comparison"]);
  assert.equal(await ipc.call("comparison.release", { token }), true, "a second time");
});

test("comparison.cancel ends the comparison that its token names, and leaves no table", async t => {
  const { ipc, ws, refs, project, tables, written } = await comparisonHost(t);
  const before = written().events;
  const query = { keys: [["t", "t"]], columns: [["y", "y"]] };
  const params = { refs: [refs.long, refs.long2], query, operationKey: "mine" };
  const goesOn = ipc.call("comparison.resolve", params);
  await active(project, goesOn);
  assert.equal((await ws.call("comparison.cancel", { token: "another" })).state, "running");
  await ws.call("comparison.release", { token: (await goesOn).table.token });

  // Two tables, and a figure and a table.
  const axes = { seriesId: "data", x: "t", y: "y", confirmAxes: true };
  for (const cancelled of [params, { ...params, refs: [refs.F, refs.long], query: axes }]) {
    const refused = ipc.refused("comparison.resolve", cancelled);
    await active(project, refused);
    await ws.call("comparison.cancel", { token: "mine" });
    await refused;
    assert.equal((await ws.call("data.operation.get")).state, "cancelled");
  }
  assert.deepEqual(tables(), []);
  assert.equal(written().events, before);
});

test("comparison.snapshot.create: a repeat is answered from the journal, before the projects are checked", async t => {
  const { ipc, ws, refs, project, second, other, journal, written, send } = await comparisonHost(t);
  const { S, T, S2, T2 } = refs;
  const calls = answerQuantity(t);
  const create = "comparison.snapshot.create";
  const meta = { requestId: "snap" };
  assert.deepEqual(await ws.refused(create, { refs: [T, T2] }, meta), [
    "INVALID_REQUEST",
    "A compatible numerical comparison is required",
  ]);
  // A snapshot keeps only the known fields of a ref.
  const snapshot = await ws.call(create, { refs: [{ ...S, more: 1 }, S2] }, meta);
  assert.deepEqual(snapshot.report.refs, [S, S2]);
  const events = journal();
  const last = events.at(-1)!;
  assert.deepEqual(
    [last.type, last.requestId, last.data.digest],
    ["ComparisonSnapshotCreated", "snap", snapshot.snapshotId],
  );
  const { report } = snapshot;
  assert.deepEqual(report.quantity, { delta: 1, unitsCompatible: true });
  assert.deepEqual(
    [report.ownerProjectId, report.confirmed, report.evidence[1]],
    [
      project.projectId,
      false,
      JSON.parse(JSON.stringify(snapshotEvidence(second, { attemptId: "R", artifactId: "S" }))),
    ],
  );
  assert.equal(calls.length, 1);

  await send("host.projects.close", { projectId: other });
  const before = written();
  for (const { name, call, refused } of [ipc, ws]) {
    assert.deepEqual(await call(create, { refs: [S, S2] }, meta), snapshot, name);
    assert.deepEqual(await call(create, { refs: [S, S2], confirmed: false }, meta), snapshot, "a default is no change");
    const reused = ["REQUEST_ID_REUSED", "Request ID reused"];
    assert.deepEqual(await refused(create, { refs: [S, S2], confirmed: true }, meta), reused, name);
    assert.deepEqual(await refused(create, { refs: [S2, S] }, meta), reused, name);
    assert.deepEqual(await refused(create, { refs: [S, S2] }, { requestId: "R/run" }), reused, "of another method");
    assert.equal((await refused(create, { refs: [S, S2] }, { requestId: "new" }))[0], "PROJECT_NOT_OPEN", name);
  }
  assert.deepEqual(written(), before);
  assert.equal(calls.length, 1, "a repeat does not calculate again");
});

test("comparison.snapshot.create: the table is given back after success and after an error", async t => {
  const { ws, refs, project, second, tables, written } = await comparisonHost(t);
  const query = { keys: [["t", "t"]], columns: [["y", "y"]] };
  const params = { refs: [refs.long, refs.long2], query };
  const create = "comparison.snapshot.create";
  const { report } = await ws.call(create, params, { requestId: "one" });
  assert.deepEqual(Object.keys(report.table).sort(), ["counts", "first100"]);
  assert.deepEqual([report.table.first100.length, report.evidence, tables()], [100, [null, null], []]);

  const before = written();
  const changed = ws.refused(create, params, { requestId: "two" });
  await active(project, changed);
  second.commit({ requestId: "meanwhile", type: "TargetChanged", data: { target: second.json({ k: 5 }) } });
  assert.deepEqual(await changed, ["REVIEW_CONFLICT", "Source changed during comparison"]);
  assert.deepEqual(written(), before, "no table, no snapshot and no event");
});

test("comparison.snapshot.create: the project stays open until the snapshot is kept", async t => {
  const { ws, refs, projectId, send } = await comparisonHost(t);
  let answer = (_: unknown) => {};
  const calls = answerQuantity(t, () => new Promise(resolve => (answer = resolve)));
  const pending = ws.call("comparison.snapshot.create", { refs: [refs.S, refs.S2] }, { requestId: "held" });
  while (!calls.length) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(send("host.projects.close", { projectId }), /Active runs or harness turns must finish/);
  answer({ delta: 1, unitsCompatible: true });
  assert.match((await pending).snapshotId, /^[a-f0-9]{64}$/);
  await send("host.projects.close", { projectId });
});

test("comparison.snapshot.list, get, verify, sources: the answers, and a source project that was closed", async t => {
  const { ipc, ws, refs, project, projectId, second, other, send } = await comparisonHost(t);
  const { S, S2, d, d2 } = refs;
  answerQuantity(t);
  const query = { keys: [["t", "t"]], columns: [["y", "y"]] };
  assert.deepEqual(await ws.call("comparison.snapshot.list"), []);
  const results = await ws.call("comparison.snapshot.create", { refs: [S, S2] }, { requestId: "results" });
  const tables = await ws.call("comparison.snapshot.create", { refs: [d, d2], query }, { requestId: "tables" });
  const { snapshotId } = results;
  const [first, last] = project.events.slice(-2);
  const sides = [project, second].map((p, i) =>
    JSON.parse(JSON.stringify(refreshComparisonSide(p, results.report.evidence[i].binding))),
  );
  for (const { name, call, refused } of [ipc, ws]) {
    assert.deepEqual(
      await call("comparison.snapshot.list"),
      [
        { snapshotId, sequence: first.seq, label: first.data.label },
        { snapshotId: tables.snapshotId, sequence: last.seq, label: last.data.label },
      ],
      name,
    );
    assert.deepEqual(await call("comparison.snapshot.get", { snapshotId }), results, name);
    assert.deepEqual(await call("comparison.snapshot.verify", { snapshotId }), { snapshotId, integrity: "verified" });
    assert.deepEqual(await call("comparison.snapshot.sources", { snapshotId }), { sides }, name);
    assert.deepEqual(await call("comparison.snapshot.sources", { snapshotId: tables.snapshotId }), {
      sides: [{ state: "unresolved" }, { state: "unresolved" }],
    });
    for (const method of ["get", "verify", "sources"].map(end => `comparison.snapshot.${end}`)) {
      const unknown = await refused(method, { snapshotId: "0".repeat(64) });
      assert.deepEqual(unknown, ["ARTIFACT_NOT_FOUND", "Unknown comparison snapshot"], method);
      assert.equal((await refused(method, { snapshotId: "0".repeat(64) }, closed))[0], "PROJECT_NOT_OPEN");
      // The project may also be named in the params, as everywhere.
      const answer = await call(method, { snapshotId });
      assert.deepEqual(await call(method, { snapshotId, projectId }, {}), answer, method);
    }
    assert.deepEqual(await refused("comparison.snapshot.get", { snapshotId }, { projectId: second.projectId }), [
      "ARTIFACT_NOT_FOUND",
      "Unknown comparison snapshot",
    ]);
  }
  // The journal names a report of another project: the file is whole, but it is not a snapshot of this one.
  const foreign = project.json({ ...results.report, ownerProjectId: second.projectId });
  project.commit({ requestId: "foreign", type: "ComparisonSnapshotCreated", data: { ...first.data, digest: foreign } });
  for (const method of ["get", "verify", "sources"].map(end => `comparison.snapshot.${end}`))
    assert.deepEqual(
      await ws.refused(method, { snapshotId: foreign }),
      ["CORRUPT_STORE", "Comparison snapshot integrity failure"],
      method,
    );
  await send("host.projects.close", { projectId: other });
  assert.deepEqual(await ws.call("comparison.snapshot.sources", { snapshotId }), {
    sides: [sides[0], { state: "missing_source" }],
  });
  assert.deepEqual(await ws.call("comparison.snapshot.verify", { snapshotId }), { snapshotId, integrity: "verified" });
});
