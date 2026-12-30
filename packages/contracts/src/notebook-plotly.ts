import { z } from "zod";
import { scientificPlotSchema } from "./results.ts";

// Read numerical series only. Keep original rich output in the document, never
// evaluate template code, HTML, renderer config, remote sources or extensions.
const title = z.union([z.string(), z.object({ text: z.string() }).transform(t => t.text)]);
const axis = z.strictObject({
  title: title.optional(),
  type: z.enum(["linear", "log"]).optional(),
  showgrid: z.boolean().optional(),
  zeroline: z.boolean().optional(),
});
const numbers = z.array(z.number()).min(1).max(1000000);
const trace = z.strictObject({
  type: z.enum(["scatter", "scattergl"]).optional(),
  mode: z.enum(["lines", "markers", "lines+markers"]).optional(),
  name: z.string().optional(),
  x: numbers.optional(),
  y: z.array(z.number().nullable()).min(1).max(1000000),
  xaxis: z.literal("x").optional(),
  yaxis: z.literal("y").optional(),
  line: z.object({ shape: z.literal("linear").optional() }).optional(),
  marker: z.unknown().optional(),
  showlegend: z.boolean().optional(),
  hovertemplate: z.string().optional(),
  error_y: z
    .strictObject({ type: z.literal("data"), array: numbers, symmetric: z.literal(true).optional() })
    .optional(),
});
const figure = z.strictObject({
  data: z.array(trace).min(1).max(64),
  layout: z
    .strictObject({
      title: title.optional(),
      xaxis: axis.optional(),
      yaxis: axis.optional(),
      template: z.unknown().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      showlegend: z.boolean().optional(),
      legend: z.unknown().optional(),
    })
    .optional(),
  config: z.unknown().optional(),
});
export function notebookPlotly(raw: unknown) {
  if (!raw) return;
  const f = figure.safeParse(raw).data;
  if (!f) return;
  const { data, layout } = f;
  const modes = new Set(data.map(s => s.mode ?? (s.y.length < 20 ? "lines+markers" : "lines")));
  if (modes.size !== 1) return;
  const [mode] = modes;
  const style = mode === "lines" ? "line" : mode === "markers" ? "dots" : "both";
  function coordinate(id: "x" | "y") {
    const a = id === "x" ? layout?.xaxis : layout?.yaxis;
    return { semanticId: "plotly." + id, label: a?.title || id, unit: "?", scale: a?.type ?? "linear" };
  }
  const plot = scientificPlotSchema.safeParse({
    schema: "adept.plot.v1",
    title: layout?.title || "Plotly",
    xAxis: coordinate("x"),
    yAxis: coordinate("y"),
    series: data.map((s, i) => ({
      id: "trace-" + i,
      label: s.name || "Trace " + (i + 1),
      x: s.x ?? s.y.map((_, j) => j),
      y: s.y,
      yErr: s.error_y?.array,
    })),
  }).data;
  if (plot) return { plot, style };
}
