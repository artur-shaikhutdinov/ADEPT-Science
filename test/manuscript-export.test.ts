import { test } from "node:test";
import assert from "node:assert/strict";
import { plotExcerpt, tableExcerpt } from "../apps/server/src/paperAssets.ts";
import type { ScientificPlotPayload } from "../packages/contracts/src/index.ts";

test("Publication plot preserves missing data gaps, an isolated observation and physical units", () => {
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
  assert.equal(plotExcerpt(plot, "Signal"), "");
});

test("Table excerpt bounds rows and escapes all user-controlled fields", () => {
  const tex = tableExcerpt(
    {
      schema: "adept.table.v1",
      columns: [
        { id: "a", label: "Read & write", type: "string", nullable: true },
      ],
      rows: Array.from({ length: 10 }, (_, i) => [
        i === 1 ? null : "\\input{demo} " + i,
      ]),
    },
    "A_B",
    false,
  );
  assert.match(tex, /6\/10 rows/);
  assert.doesNotMatch(tex, /\\input|demo\\\} 6/);
  assert.ok(tex.includes("A\\_B") && tex.includes("Read \\& write"));
});
