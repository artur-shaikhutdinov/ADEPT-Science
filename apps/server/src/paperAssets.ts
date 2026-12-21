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
  totalRows = table.rows.length,
) {
  const columns = table.columns.slice(0, 5);
  const rows = table.rows.slice(0, 6);
  const cell = (v: string | number | null | boolean) =>
    typeof v === "number" ? display(v) : escapeTex(String(v ?? "—"));
  const counts =
    rows.length +
    "/" +
    totalRows +
    (ru ? " строк, " : " rows, ") +
    columns.length +
    "/" +
    table.columns.length +
    (ru ? " столбцов" : " columns");
  const caption = "\\caption{" + escapeTex(title) + " (" + counts + ")}";
  const grid = [
    "\\begin{tabular}{" + "r".repeat(columns.length) + "}",
    columns.map(label).join(" & ") + "\\\\ \\hline",
    ...rows.map(row => row.slice(0, columns.length).map(cell).join(" & ") + "\\\\"),
    "\\end{tabular}",
  ].join("\n");
  // sn-jnl opens threeparttable for every table. Its width measurement must
  // see the outer tabular before any graphicx scaling group is entered.
  if (template === "springer")
    return [
      "\\sbox{\\adeptTable}{" + grid + "}",
      "\\begin{table}[htbp]",
      caption,
      "\\begin{tabular}{@{}c@{}}",
      "\\resizebox{\\linewidth}{!}{\\usebox{\\adeptTable}}",
      "\\end{tabular}\\end{table}",
    ].join("\n");
  return ["\\begin{table}[htbp]\\centering", caption, "\\resizebox{\\linewidth}{!}{" + grid + "}\\end{table}"].join(
    "\n",
  );
}

// Render a named data series and its vertical uncertainty. Never bridge missing observations.
export function plotExcerpt(plot: ScientificPlotPayload, title: string, ru = false) {
  const series = plot.series.find(s => s.role === "data") ?? plot.series[0];
  // Preserve endpoints and extrema of both axes and uncertainty bounds in
  // source order. Track contiguous runs before sampling to preserve gaps.
  type Point = { x: number; y: number; i: number; bounds: number[]; run: number };
  const points: Point[] = [];
  const stride = series.x.length > 4000 ? Math.ceil(series.x.length / 500) : 1;
  const bucket: Point[] = [];
  const measures = [
    (p: Point) => p.x,
    (p: Point) => -p.x,
    (p: Point) => p.y,
    (p: Point) => -p.y,
    (p: Point) => p.bounds[0] ?? p.y,
    (p: Point) => -(p.bounds[1] ?? p.y),
  ];
  function flush() {
    if (!bucket.length) return;
    const selected = new Set([bucket[0], bucket[bucket.length - 1]]);
    for (const value of measures) selected.add(bucket.reduce((a, b) => (value(a) <= value(b) ? a : b)));
    points.push(...[...selected].sort((a, b) => a.i - b.i));
    bucket.length = 0;
  }
  let run = 0,
    last = -1,
    validCount = 0;
  const logX = plot.xAxis.scale === "log",
    logY = plot.yAxis.scale === "log";
  const valid = (v: number, log: boolean) => Number.isFinite(v) && (!log || v > 0);
  let excluded = 0,
    omittedBars = 0;
  series.y.forEach((y, i) => {
    if (stride > 1 && i % stride === 0) flush();
    if (y == null) return;
    const x = series.x[i];
    if (!valid(x, logX) || !valid(y, logY)) {
      excluded++;
      return;
    }
    const err = series.yErr?.[i];
    const low = err == null ? series.yLow?.[i] : y - err;
    const high = err == null ? series.yHigh?.[i] : y + err;
    let bounds: number[] = [];
    if (low != null && high != null) {
      if (valid(low, logY) && valid(high, logY)) bounds = [low, high];
      else omittedBars++;
    }
    if (last + 1 !== i) run++;
    last = i;
    validCount++;
    (stride === 1 ? points : bucket).push({ x, y, i, bounds, run });
  });
  flush();
  if (!points.length) return "";
  function axis(values: number[], extent: number, log: boolean) {
    let lo = Math.min(...values),
      hi = Math.max(...values);
    if (lo === hi) {
      const pad = Math.abs(lo) * 0.05 || (log ? 0 : 1);
      lo -= pad;
      hi += pad;
    }
    const transform = (v: number) => (log ? Math.log10(v) : v);
    const origin = transform(lo),
      span = transform(hi) - origin;
    if (!Number.isFinite(span) || span <= 0) throw Error("Unsupported plot range");
    return { lo: display(lo), hi: display(hi), map: (n: number) => extent * ((transform(n) - origin) / span) };
  }
  const x = axis(
    points.map(p => p.x),
    240,
    logX,
  );
  const y = axis(
    points.flatMap(p => [p.y, ...p.bounds]),
    110,
    logY,
  );
  const pair = (a: number, b: number) => "(" + a.toFixed(3) + "," + b.toFixed(3) + ")";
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
    if (p.bounds.length) {
      const lo = y.map(p.bounds[0]),
        hi = y.map(p.bounds[1]);
      if (hi > lo) lines.push("\\put" + pair(a, lo) + "{\\line(0,1){" + (hi - lo).toFixed(3) + "}}");
      for (const bound of [lo, hi]) lines.push("\\put" + pair(a - 1, bound) + "{\\line(1,0){2}}");
    }
    if (prev && prev.run === p.run) {
      const c = x.map(prev.x),
        d = y.map(prev.y);
      lines.push(
        // The 2021 LaTeX picture implementation can choose zero steps for
        // sub-point segments and then divide by zero. Set a positive count.
        "\\qbezier[" +
          Math.max(1, Math.ceil(Math.hypot(a - c, b - d) * 5)) +
          "]" +
          pair(c, d) +
          pair((a + c) / 2, (b + d) / 2) +
          pair(a, b),
      );
    } else if (points[i + 1]?.run !== p.run) {
      lines.push("\\put" + pair(a, b) + "{\\circle*{2}}");
    }
  }
  lines.push(
    "\\end{picture}}",
    "\\caption{" +
      escapeTex(
        title +
          " — " +
          series.label +
          (logX ? " · log X" : "") +
          (logY ? " · log Y" : "") +
          (points.length < validCount
            ? (ru ? " · прорежено " : " · sampled ") + points.length + "/" + validCount
            : "") +
          (excluded ? " · excluded: " + excluded : "") +
          (omittedBars ? " · omitted intervals: " + omittedBars : ""),
      ) +
      "}\\end{figure}",
  );
  return lines.join("\n");
}

export function paperAssets(project: Project, bindings: ManuscriptBinding[], ru: boolean, template = "article") {
  const sections: string[] = [];
  let budget = 8 * 1024 * 1024;
  for (const b of bindings) {
    const a = project.results.get(b.attemptId)?.artifacts.find(item => item.artifactId === b.artifactId);
    if (!a || a.digest !== b.artifactDigest) continue;
    // Calibration CSV is a fixed, unquoted numeric worker format. Read
    // the verified first block only. It starts with the actual CSV header.
    if (
      a.kind === "table" &&
      a.format === "csv" &&
      a.artifactId === "observations" &&
      a.columns.map(c => c.id).join(",") === "id,x,y,sigma,fit,residual"
    ) {
      const first = a.blocks?.[0]?.digest ?? a.digest;
      const size = project.objectByteLength(first);
      if (size <= budget) {
        budget -= size;
        const [header, ...records] = project.bytes(first).toString("utf8").split(/\r?\n/, 7);
        if (header !== "id,x,y,sigma,fit,residual") throw Error("Unexpected observation header");
        const rows = records.filter(Boolean).map(line =>
          line.split(",").map(v => {
            if (v === "") return null;
            if (!/^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(v)) throw Error("Invalid numeric observation");
            return Number(v);
          }),
        );
        if (rows.length !== Math.min(6, a.rowCount)) throw Error("Incomplete observation preview");
        const sample = scientificTableSchema.parse({ schema: "adept.table.v1", columns: a.columns, rows });
        sections.push(tableExcerpt(sample, b.value, ru, template, a.rowCount));
        continue;
      }
    }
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
    if (a.kind === "figure") {
      const plot = scientificPlotSchema.parse(raw);
      const total = a.metadata?.total;
      const shown = (plot.series.find(s => s.role === "data") ?? plot.series[0]).x.length;
      const caption =
        typeof total === "number" && total > shown
          ? b.value + (ru ? " · прорежено " : " · sampled ") + shown + "/" + total
          : b.value;
      sections.push(plotExcerpt(plot, caption, ru));
    } else sections.push(tableExcerpt(scientificTableSchema.parse(raw), b.value, ru, template));
  }
  return sections.join("\n");
}
