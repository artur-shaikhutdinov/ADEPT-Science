import { test } from "node:test";
import assert from "node:assert/strict";
import { paperAssets, plotExcerpt, tableExcerpt } from "../apps/server/src/paperAssets.ts";
import type { ScientificPlotPayload } from "../packages/contracts/src/index.ts";

test("Publication plot preserves missing data gaps, an isolated observation and physical units [US-090][US-092]", () => {
  const plot: ScientificPlotPayload = {
    schema: "adept.plot.v1",
    title: "Samples",
    xAxis: { label: "t", unit: "s", semanticId: "time" },
    yAxis: { label: "V", unit: "V", semanticId: "voltage" },
    series: [{ label: "signal", id: "a", x: [0, 1, 2, 3], y: [0, 0, null, 0] }],
  };
  const tex = plotExcerpt(plot, "Signal");
  assert.equal(tex.match(/\\qbezier/g)?.length, 1);
  assert.ok(tex.includes("\\circle*{2}"));
  assert.ok(tex.includes("t [s]") && tex.includes("V [V]"));
  assert.doesNotMatch(tex, /NaN|Infinity/);
  plot.series[0].yErr = [1, 1, null, 1];
  const withBars = plotExcerpt(plot, "Signal");
  assert.equal(withBars.match(/\\line\(1,0\)\{2\}/g)?.length, 6);
  assert.equal(withBars.match(/\\qbezier/g)?.length, 1);
  plot.xAxis.scale = "log";
  plot.yAxis.scale = "log";
  plot.series[0].y = [1, 3, null, 1];
  const log = plotExcerpt(plot, "Signal");
  assert.match(log, /log X · log Y · excluded: 1 · omitted intervals: 1/);
  assert.doesNotMatch(log, /NaN|Infinity|qbezier/);
});

test("Long PDF series retain a single spike and never draw across a missing value", () => {
  const x = Array.from({ length: 150001 }, (_, i) => i);
  const y = x.map(i => (i === 70001 ? null : i === 10001 ? 99 : 1));
  const tex = plotExcerpt(
    {
      schema: "adept.plot.v1",
      title: "Signal",
      xAxis: { label: "Time", semanticId: "time", unit: "s" },
      yAxis: { label: "Signal", semanticId: "signal", unit: "V" },
      series: [{ label: "measurement", id: "m", x, y }],
    },
    "Signal",
  );
  const count = Number(tex.match(/sampled (\d+)\/150000/)?.[1]);
  assert.ok(count > 0 && count <= 4000);
  assert.equal(tex.match(/\\qbezier/g)?.length, count - 2);
  assert.ok(tex.includes("(16.002,110.000)"));
  // Automatic step selection in the packaged picture macros can divide by zero.
  assert.equal(tex.match(/\\qbezier\[[1-9]\d*\]/g)?.length, count - 2);
  assert.ok(tex.includes("\\qbezier[1]"));
});

test("Table excerpt bounds rows and escapes all user-controlled fields", () => {
  const tex = tableExcerpt(
    {
      schema: "adept.table.v1",
      columns: [{ id: "a", label: "Read & write", type: "string", nullable: true }],
      rows: Array.from({ length: 10 }, (_, i) => [i === 1 ? null : "\\input{demo} " + i]),
    },
    "A_B",
    false,
  );
  assert.match(tex, /6\/10 rows/);
  assert.doesNotMatch(tex, /\\input|demo\\\} 6/);
  assert.ok(tex.includes("A\\_B") && tex.includes("Read \\& write"));
});

test("Calibration table uses real numeric rows from the first verified block only", () => {
  const csv =
    "id,x,y,sigma,fit,residual\r\n" +
    Array.from({ length: 8 }, (_, i) => [i + 1, i, 123 + i, "", 123, 0].join(",") + "\r\n").join("");
  const columns = ["id", "x", "y", "sigma", "fit", "residual"].map((id, i) => ({
    id,
    label: id,
    type: i ? "number" : "integer",
    nullable: id === "sigma",
  }));
  const a = {
    kind: "table",
    format: "csv",
    artifactId: "observations",
    digest: "manifest",
    columns,
    rowCount: 5242880,
    blocks: [{ digest: "first" }, { digest: "never-read" }],
  };
  const project = {
    results: new Map([["CAL1", { artifacts: [a] }]]),
    objectByteLength: () => csv.length,
    bytes: (key: string) => {
      assert.equal(key, "first");
      return Buffer.from(csv);
    },
  };
  const tex = paperAssets(
    project as any,
    [{ attemptId: "CAL1", artifactDigest: a.digest, artifactId: a.artifactId, value: "Measurements" } as any],
    false,
  );
  assert.match(tex, /6\/5242880 rows/);
  assert.match(tex, /1 & 0 & 123 & — & 123/);
  assert.doesNotMatch(tex, /7 & 6 & 129/);
});
