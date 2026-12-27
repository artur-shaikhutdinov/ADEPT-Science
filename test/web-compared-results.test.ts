import { test } from "node:test";
import assert from "node:assert/strict";
import { comparablePair, readCompared } from "../apps/web/src/lib/comparedResults.ts";
import type { WsTransportClient } from "../apps/web/src/transport/client.ts";

// Which two results the window compares, and what it reads of them (R4, #64).

type Client = Pick<WsTransportClient, "request">;

const check = { name: "cas", passed: true };
const attempt = (id: string, passed = true) => ({
  id,
  execution: "Complete",
  freshness: "Current",
  primaryValue: 1,
  checks: [{ ...check, passed }],
});
const summary = (...attempts: object[]) => ({ projectId: "A", bindingId: "b", attempts }) as never;
const none = { leftId: "", rightId: "" };

test("compared are the first result and R2, or the last one, unless others were chosen", () => {
  const four = summary(attempt("R1"), attempt("R2"), attempt("failed", false), attempt("R3"));
  assert.deepEqual(comparablePair(four, none), { leftId: "R1", rightId: "R2" });
  assert.deepEqual(comparablePair(summary(attempt("a"), attempt("b"), attempt("c")), none), {
    leftId: "a",
    rightId: "c",
  });
  const chosen = { leftId: "R2", rightId: "R3" };
  assert.deepEqual(comparablePair(four, chosen), chosen);
  assert.deepEqual(comparablePair(four, { leftId: "failed", rightId: "gone" }), {
    leftId: "R1",
    rightId: "R2",
  });
  assert.deepEqual(comparablePair(four, { leftId: "R3", rightId: "R1" }), { leftId: "R3", rightId: "R2" });
  assert.equal(comparablePair(summary(attempt("R1"), attempt("failed", false)), none), null);
});

const plot = (unit: string, y: (number | null)[], semanticId = "position") => ({
  xAxis: { semanticId: "time", unit: "s" },
  yAxis: { semanticId, unit },
  series: [{ x: [0, 1], y, yErr: [1, null], yLow: [0, null] }],
});

async function read(plots: Record<string, unknown>, conversion: unknown = null, refused: string[] = []) {
  const sent: string[] = [];
  const request = async (method: string, params: Record<string, string>, meta: { projectId: string }) => {
    sent.push([method, params.attemptId ?? params.leftId ?? "", meta.projectId].join(" "));
    if (refused.includes(method)) throw new Error(method);
    if (method === "graph.compare") return { of: params };
    if (method === "plot.convertAxes") return conversion;
    const { attemptId } = params;
    const numeric = { artifactId: "f", kind: "figure", origin: "numeric", seriesDigest: `digest of ${attemptId}` };
    return { attemptId, manifest: { artifacts: attemptId in plots ? [{ kind: "table" }, numeric] : [] } };
  };
  const readPlot = async (figure: { attemptId: string; digest?: string }) => {
    assert.equal(figure.digest, `digest of ${figure.attemptId}`);
    if (!plots[figure.attemptId]) throw new Error("no plot");
    return structuredClone(plots[figure.attemptId]) as never;
  };
  const results = await readCompared({ request } as unknown as Client, "A", { leftId: "R1", rightId: "R2" }, readPlot);
  return { ...results, sent };
}

test("the second plot is shown in the units of the first", async () => {
  const same = await read({ R1: plot("m", [1, 2]), R2: plot("m", [3, 4]) });
  assert.deepEqual(same.right?.plot, plot("m", [3, 4]));
  assert.deepEqual(same.sent, ["graph.compare R1 A", "graph.evidence.get R1 A", "graph.evidence.get R2 A"]);

  const conversion = [
    { scale: 1, offset: 0 },
    { scale: -2, offset: 1 },
  ];
  const other = await read({ R1: plot("m", [1, 2]), R2: plot("cm", [3, null]) }, conversion);
  assert.deepEqual(other.right?.plot, {
    ...plot("m", [-5, null]),
    conversion,
    series: [{ x: [0, 1], y: [-5, null], yErr: [2, null], yLow: [1, null], yHigh: undefined }],
  });
  assert.equal(other.sent.at(-1), "plot.convertAxes  A");
});

test("two plots that cannot have the same axes: the second is left out", async () => {
  const [R1, cm] = [plot("m", [1, 2]), plot("cm", [3, 4])];
  assert.equal((await read({ R1, R2: cm })).right?.plot, null);
  assert.equal((await read({ R1, R2: cm }, [], ["plot.convertAxes"])).right?.plot, null);
  const { left, right, sent } = await read({ R1, R2: plot("m", [1, 2], "energy") });
  assert.deepEqual([left?.plot, right?.plot, sent.length], [R1, null, 3]);
});

test("what cannot be read is null and in the console, and the rest is shown", async t => {
  const error = t.mock.method(console, "error", () => {});
  const { comparison, left, right } = await read({ R2: null }, null, ["graph.compare"]);
  assert.deepEqual([comparison, right], [null, null]);
  assert.equal(left?.manifest.artifacts.length, 0);
  assert.equal(error.mock.callCount(), 2);
});
