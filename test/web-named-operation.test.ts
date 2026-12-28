// Which operation a Cancel button of the window stops: its own, and no other one that runs in the project.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { hasActiveData } from "../apps/server/src/data.ts";
import { NamedOperation } from "../apps/web/src/lib/namedOperation.ts";
import type { ServiceError } from "../packages/contracts/src/index.ts";
import { dataHost, seedDataset } from "./data-fixture.ts";

const XY = [{ id: "x" }, { id: "y" }];
const CSV = "x,y\n1,2.1\n2,3.9\n3,6.1\n4,8\n";

async function windows(t: TestContext) {
  const refs = {} as Record<"d" | "e", ReturnType<typeof seedDataset>>;
  const host = await dataHost(t, p => {
    refs.d = seedDataset(p, "d", XY, CSV);
    refs.e = seedDataset(p, "e", XY, CSV + "5,10\n");
  });
  const { d: source } = refs;
  return { ...host, refs, source, fit: { source, x: "x", y: "y", model: "linear" as const } };
}
const outcome = (answer: Promise<unknown>) =>
  answer.then(
    () => "done",
    (err: ServiceError) => err.failure.message,
  );

test("the Cancel button of a table stops its own calculation, also before the window has heard of it", async t => {
  const { ws, source, fit, project } = await windows(t);
  const operation = new NamedOperation();
  await operation.cancel(); // Nothing was started, so nothing is asked.
  for (const [method, params] of [
    ["table.statistics", { source }],
    ["plot.query", { source, x: "x", y: "y" }],
    ["calibration.preview", fit],
    ["science.calibration.run", fit],
  ] as const) {
    const answer = outcome(operation.run(ws.call, method, params));
    await operation.cancel();
    assert.notEqual(await answer, "done", method);
    assert.equal((await ws.call("data.operation.get")).state, "cancelled", method);
  }
  assert.equal(project.results.size, 0);
  assert.equal(await outcome(operation.run(ws.call, "table.query", { source })), "done", "the next one is not stopped");
});

test("the Cancel button of a table stops nothing that another window has started", async t => {
  const { ipc, ws, source, fit, project } = await windows(t);
  const operation = new NamedOperation();
  const other = new NamedOperation();
  // The own calculation has ended, but the button may still be there when the calibration begins.
  await operation.run(ws.call, "table.query", { source });
  const calibration = other.run(ipc.call, "science.calibration.run", fit);
  await operation.cancel();
  // Refused, since the project works already: its name is known, and the calibration still is another operation.
  const refused = outcome(operation.run(ws.call, "table.statistics", { source }));
  await operation.cancel();
  assert.equal(await refused, "Operation running");
  const { attemptId } = await calibration;
  assert.deepEqual([...project.results.keys()], [attemptId]);
});

test("a cancel goes to the project in which the calculation was started", async () => {
  const sent: unknown[] = [];
  const source = { datasetId: "d" };
  const rpc = (project: string) => async (method: string, params: object) =>
    void sent.push([project, method, params]) as never;
  const operation = new NamedOperation();
  await operation.run(rpc("A"), "table.query", { source, offset: 1 });
  await operation.cancel();
  const [[, , { operationKey, ...query }]] = sent as [[string, string, Record<string, unknown>]];
  assert.deepEqual(query, { source, offset: 1 });
  assert.deepEqual(sent[1], ["A", "data.operation.cancel", { token: operationKey }]);
  await operation.run(rpc("B"), "table.query", { source });
  assert.notEqual((sent[2] as [string, string, { operationKey: string }])[2].operationKey, operationKey);
});

test("a comparison that waits is not cancelled by a request that names another operation too", async t => {
  const { ws, refs, project, fit } = await windows(t);
  const calibration = ws.call("science.calibration.run", { ...fit, operationKey: "fit" });
  const query = { keys: [["x", "x"]] };
  const waits = outcome(ws.call("graph.compare.v2", { refs: [refs.d, refs.e], query, operationKey: "compare" }));
  const states = [];
  for (const params of [{ token: "compare", id: "another" }, { token: "fit2" }, { token: "compare" }])
    states.push((await ws.call("comparison.cancel", params)).state);
  assert.deepEqual(states, ["queued", "running", "cancelled"]);
  assert.equal(await waits, "Cancelled");
  assert.ok((await calibration).attemptId);
  assert.equal(hasActiveData(project), false);
});

test("the name of an operation is not kept with its result", async t => {
  const { ipc, base, project, fit, source } = await windows(t);
  const { attemptId } = await ipc.call("science.calibration.run", { ...fit, operationKey: "one" });
  assert.doesNotMatch(JSON.stringify(project.evidence(attemptId).input), /operationKey/);
  const again = await ipc.call("project.rerunVerify", { attemptId });
  assert.equal(again.passed, true);
  const dest = path.join(base, "rows.csv");
  await ipc.call("data.export", { source, dest, operationKey: "two" });
  assert.deepEqual(JSON.parse(fs.readFileSync(dest + ".provenance.json", "utf8")).query, { source });
});

test("every cancel in the code of the window says what it stops", () => {
  const src = path.join(import.meta.dirname, "../apps/web/src");
  const calls = (fs.readdirSync(src, { recursive: true }) as string[])
    .filter(name => /\.tsx?$/.test(name))
    .flatMap(
      name =>
        fs.readFileSync(path.join(src, name), "utf8").match(/"(data\.operation|comparison)\.cancel".{0,20}/g) ?? [],
    );
  assert.equal(calls.length, 3);
  for (const call of calls) assert.match(call, /cancel", \{ (id|token): /);
});
