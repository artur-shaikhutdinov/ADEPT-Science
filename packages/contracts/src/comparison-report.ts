type Row = Record<string, unknown>;
/** The parts of a comparison report (graph.compare.v2, or its export) that get a table; the whole report follows as JSON. */
export type ComparisonMarkdownInput = {
  refs: Row[];
  reason?: unknown;
  quantity?: Row;
  result?: { metrics?: Row[] };
  table?: { counts: Row; first100?: Row[]; rows?: Row[] };
};

/** Keep data from project files inert even in Markdown readers with inline HTML. */
export function comparisonMarkdown(report: ComparisonMarkdownInput, locale = "en"): string {
  const ru = locale === "ru";
  const lines = ["# ADEPT Science · A ↔ B", "", "Δ = B − A", ""];
  const cell = (v: unknown) =>
    String(v ?? "—")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replace(/[\\|\u0060*_[\]~]/g, c => "&#" + c.charCodeAt(0) + ";")
      .replace(/\s+/g, " ");
  function grid(title: string, rows: Record<string, unknown>[]) {
    if (!rows.length) return;
    const keys = [...new Set(rows.flatMap(row => Object.keys(row)))];
    if (!keys.length) return;
    lines.push(
      "## " + title,
      "",
      "| " + keys.map(cell).join(" | ") + " |",
      "| " + keys.map(() => "---").join(" | ") + " |",
    );
    for (const row of rows) lines.push("| " + keys.map(k => cell(row[k])).join(" | ") + " |");
    lines.push("");
  }
  grid(
    ru ? "Источники" : "Sources",
    report.refs.map((r, i) => ({
      "A/B": "AB"[i],
      project: r.projectId,
      source: r.attemptId ?? r.datasetId,
      revision: r.inputRevision ?? r.revision,
      artifact: r.artifactId,
      "SHA-256": r.digest,
    })),
  );
  if (report.reason) lines.push("⚠ " + cell(report.reason), "");
  if (report.quantity) grid(ru ? "Величины" : "Quantities", [report.quantity]);
  if (report.result?.metrics) grid(ru ? "Метрики" : "Metrics", report.result.metrics);
  if (report.table) {
    grid(ru ? "Сводка" : "Summary", [report.table.counts]);
    grid(ru ? "Первые 100 различий" : "First 100 differences", report.table.first100 ?? report.table.rows!);
  }
  lines.push(
    ru ? "## Параметры и результаты" : "## Parameters and results",
    "",
    ...JSON.stringify(report, null, 2)
      .split("\n")
      .map(line => "    " + line),
  );
  return lines.join("\n") + "\n";
}
