import {
  scientificPlotSchema,
  scientificTableSchema,
  type ScientificPlotPayload,
  type ScientificTablePayload,
} from "../../../packages/contracts/src/index.ts";
import type { Project } from "../../../packages/storage/src/index.ts";
import type { ManuscriptBinding } from "../../../packages/contracts/src/paper.ts";
import { escapeTex } from "./paperTex.ts";

const display = (v: number) => Number(v.toPrecision(5)).toString();
const label = (column: { label: string; unit?: string }) =>
  escapeTex(column.label + (column.unit ? " [" + column.unit + "]" : ""));

export function tableExcerpt(
  table: ScientificTablePayload,
  title: string,
  ru: boolean,
  template = "article",
) {
  const columns = table.columns.slice(0, 5);
  const rows = table.rows.slice(0, 6);
  const cell = (v: string | number | null | boolean) =>
    typeof v === "number" ? display(v) : escapeTex(String(v ?? "—"));
  const counts =
    rows.length +
    "/" +
    table.rows.length +
    (ru ? " строк, " : " rows, ") +
    columns.length +
    "/" +
    table.columns.length +
    (ru ? " столбцов" : " columns");
  const caption = "\\caption{" + escapeTex(title) + " (" + counts + ")}";
  const grid = [
    "\\begin{tabular}{" + "r".repeat(columns.length) + "}",
    columns.map(label).join(" & ") + "\\\\ \\hline",
    ...rows.map(
      (row) => row.slice(0, columns.length).map(cell).join(" & ") + "\\\\",
    ),
    "\\end{tabular}",
  ].join("\n");
  // sn-jnl opens threeparttable for every table. Its width measurement must
  // see the outer tabular before any graphicx scaling group is entered.
  if (template === "springer") return [
    "\\sbox{\\adeptTable}{" + grid + "}",
    "\\begin{table}[htbp]",
    caption,
    "\\begin{tabular}{@{}c@{}}",
    "\\resizebox{\\linewidth}{!}{\\usebox{\\adeptTable}}",
    "\\end{tabular}\\end{table}",
  ].join("\n");
  return [
    "\\begin{table}[htbp]\\centering", caption,
    "\\resizebox{\\linewidth}{!}{" + grid + "}\\end{table}",
  ].join("\n");
}

// A single explicitly named linear series. Never draw a line across missing observations.
export function plotExcerpt(plot: ScientificPlotPayload, title: string) {
  const series = plot.series.find((s) => s.role === "data") ?? plot.series[0];
  if (
    series.x.length > 4000 ||
    series.yErr ||
    series.yLow ||
    plot.xAxis.scale === "log" ||
    plot.yAxis.scale === "log"
  )
    return "";
  const points = series.y.flatMap((y, i) =>
    y == null ? [] : [{ x: series.x[i], y, i }],
  );
  if (!points.length) return "";
  function axis(values: number[], extent: number) {
    let lo = Math.min(...values),
      hi = Math.max(...values);
    if (lo === hi) {
      const pad = Math.abs(lo) * 0.05 || 1;
      lo -= pad;
      hi += pad;
    }
    if (!Number.isFinite(hi - lo) || hi <= lo)
      throw Error("Unsupported plot range");
    return {
      lo: display(lo),
      hi: display(hi),
      map: (n: number) => extent * ((n - lo) / (hi - lo)),
    };
  }
  const x = axis(
      points.map((p) => p.x),
      240,
    ),
    y = axis(
      points.map((p) => p.y),
      110,
    );
  const pair = (a: number, b: number) =>
    "(" + a.toFixed(3) + "," + b.toFixed(3) + ")";
  const lines = [
    "\\begin{figure}[htbp]\\centering",
    "\\setlength{\\unitlength}{1pt}\\resizebox{\\linewidth}{!}{\\begin{picture}(310,164)(-55,-32)",
    "\\put(0,0){\\line(1,0){240}}\\put(0,0){\\line(0,1){110}}",
    "\\put(-4,110){\\makebox(0,0)[r]{" + y.hi + "}}",
    "\\put(-4,0){\\makebox(0,0)[r]{" + y.lo + "}}",
    "\\put(0,-9){\\makebox(0,0)[l]{" + x.lo + "}}",
    "\\put(240,-9){\\makebox(0,0)[r]{" + x.hi + "}}",
    "\\put(120,-23){\\makebox(0,0){" + label(plot.xAxis) + "}}",
    "\\put(0,122){\\makebox(0,0)[l]{" + label(plot.yAxis) + "}}",
  ];
  for (const [i, p] of points.entries()) {
    const a = x.map(p.x),
      b = y.map(p.y),
      prev = points[i - 1];
    if (prev && prev.i + 1 === p.i) {
      const c = x.map(prev.x),
        d = y.map(prev.y);
      lines.push(
        "\\qbezier" + pair(c, d) + pair((a + c) / 2, (b + d) / 2) + pair(a, b),
      );
    } else if (points[i + 1]?.i !== p.i + 1) {
      lines.push("\\put" + pair(a, b) + "{\\circle*{2}}");
    }
  }
  lines.push(
    "\\end{picture}}",
    "\\caption{" + escapeTex(title + " — " + series.label) + "}\\end{figure}",
  );
  return lines.join("\n");
}

export function paperAssets(
  project: Project,
  bindings: ManuscriptBinding[],
  ru: boolean,
  template = "article",
) {
  const sections: string[] = [];
  let budget = 8 * 1024 * 1024;
  for (const b of bindings) {
    const a = project.results
      .get(b.attemptId)
      ?.artifacts.find((item) => item.artifactId === b.artifactId);
    if (!a || a.digest !== b.artifactDigest) continue;
    const hash =
      a.kind === "figure"
        ? a.seriesDigest
        : a.kind === "table" && !a.blocks && a.format === "json"
          ? a.digest
          : undefined;
    if (!hash) continue;
    const size = project.objectByteLength(hash);
    if (size > budget) continue;
    budget -= size;
    const raw = JSON.parse(project.bytes(hash).toString("utf8"));
    if (a.kind === "figure")
      sections.push(plotExcerpt(scientificPlotSchema.parse(raw), b.value));
    else
      sections.push(
        tableExcerpt(scientificTableSchema.parse(raw), b.value, ru, template),
      );
  }
  return sections.join("\n");
}
