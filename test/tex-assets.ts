import { tableExcerpt, plotExcerpt } from "../apps/server/src/paperAssets.ts";

export function publicationFixture(template: string, language: string) {
  return (
    plotExcerpt(
      {
        schema: "adept.plot.v1",
        title: "Signal",
        xAxis: { label: "t", unit: "s", semanticId: "time" },
        yAxis: { label: "x", unit: "m", semanticId: "position" },
        series: [{ id: "signal", label: "x(t)", x: [0, 1, 2], y: [1, 0, -1], yErr: [0.1, 0.2, 0.1] }],
      },
      "Oscillator",
    ) +
    "\n" +
    tableExcerpt(
      {
        schema: "adept.table.v1",
        columns: ["t", "x", "v", "energy", "residual"].map(id => ({ id, label: id, type: "number", nullable: false })),
        rows: Array.from({ length: 8 }, (_, i) => [i, Math.cos(i), -Math.sin(i), 1, 0]),
      },
      "Trajectory",
      language === "ru",
      template,
    )
  );
}
