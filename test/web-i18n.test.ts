import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import path from "node:path";
import { countInlineLocale, inlineLocaleByFile, type InlineLocaleCounts } from "./web-inline-locale.ts";

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
}

test("apps/web EN and RU i18n catalogs have 100% key and placeholder parity", () => {
  const en = JSON.parse(fs.readFileSync(path.resolve("apps/web/src/i18n/en.json"), "utf8")) as Record<string, string>;
  const ru = JSON.parse(fs.readFileSync(path.resolve("apps/web/src/i18n/ru.json"), "utf8")) as Record<string, string>;
  const enKeys = Object.keys(en).sort();
  const ruKeys = Object.keys(ru).sort();
  assert.deepEqual(ruKeys, enKeys);
  assert.ok(enKeys.length >= 60, "Expected comprehensive i18n catalog");
  for (const k of enKeys) {
    assert.ok(en[k].trim().length > 0, `Empty EN string for ${k}`);
    assert.ok(ru[k].trim().length > 0, `Empty RU string for ${k}`);
    assert.deepEqual(placeholders(ru[k]), placeholders(en[k]), `Placeholder mismatch for ${k}`);
  }
});

test("apps/web components avoid stray hardcoded English labels in JSX buttons and headings", () => {
  const dir = path.resolve("apps/web/src/components");
  const files = fs.readdirSync(dir).filter(f => f.endsWith(".tsx"));
  // Allowed technical/short literals: EN, RU, Ctrl+K, @run:R2, @binding:oscillator.period, ×, +, -
  const forbidden = /<(?:button|h1|h2|h3)\b[^>]*>\s*([A-Z][a-z]{3,}(?:\s+[A-Za-z]+)*)\s*<\/(?:button|h1|h2|h3)>/g;
  const violations: string[] = [];
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), "utf8");
    for (const m of src.matchAll(forbidden)) {
      violations.push(`${f}: "${m[1]}"`);
    }
  }
  assert.deepEqual(violations, [], `Hardcoded English JSX labels found: ${violations.join(", ")}`);
});

// UX-10 (#81): strings that bypass the catalog may only go down. Each count is per file; a file not listed has none.
// When a follow-up moves strings into en.json/ru.json, lower (or drop) its entry here in the same change.
const INLINE_LOCALE_BASELINE: Record<string, Partial<InlineLocaleCounts>> = {
  "components/ComparisonRefresh.tsx": { ruTernary: 14 },
  "components/DataTableViewer/Workbench.tsx": { inlinePair: 52 },
  "components/PaperConflict.tsx": { ruTernary: 9 },
  "components/PaperLibrary.tsx": { ruTernary: 32 },
  "components/Papers.tsx": { ruTernary: 68 },
  "components/PdfReader.tsx": { ruTernary: 11 },
  "components/ProvenanceGraph.tsx": { ruTernary: 21 },
  "components/ScientificPlot/Plot.tsx": { inlinePair: 21 },
  "components/ScientificWorkspace.tsx": { inlinePair: 1 },
  "components/ZoteroBatch.tsx": { ruTernary: 14 },
  "components/ZoteroMaterials.tsx": { ruTernary: 14 },
  "components/ZoteroPanel.tsx": { ruTernary: 49 },
};

test("UX-10: inline-locale strings never grow, per file (ratchet)", () => {
  const actual = inlineLocaleByFile(path.resolve("apps/web/src"));
  const problems: string[] = [];
  for (const file of new Set([...Object.keys(actual), ...Object.keys(INLINE_LOCALE_BASELINE)])) {
    for (const kind of ["localeTernary", "ruTernary", "inlinePair"] as const) {
      const now = actual[file]?.[kind] ?? 0;
      const allowed = INLINE_LOCALE_BASELINE[file]?.[kind] ?? 0;
      if (now > allowed) problems.push(`${file}: ${kind} ${now} > ${allowed}; put the text in en.json/ru.json`);
      if (now < allowed) problems.push(`${file}: ${kind} went down to ${now}; lower the baseline from ${allowed}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("UX-10: the inline-locale counter sees each pattern, also across lines, and skips className toggles", () => {
  assert.deepEqual(countInlineLocale(`label: locale === "ru" ? "Да" : "Yes"`), {
    localeTernary: 1,
    ruTernary: 0,
    inlinePair: 0,
  });
  assert.equal(countInlineLocale(`{props.locale === "ru"\n  ? "Импорт"\n  : "Import"}`).localeTernary, 1);
  assert.equal(countInlineLocale(`className={props.locale === "ru" ? "active" : ""}`).localeTernary, 0);
  assert.equal(countInlineLocale(`const t = (key, en) => (locale === "ru" ? key : en);`).localeTernary, 0);
  assert.equal(countInlineLocale(`{ru ? "Сохранить" : "Save"} {ru\n ? "a" : "b"} x?.ru ?? y`).ruTernary, 2);
  assert.equal(countInlineLocale(`t("Данные", "Data") + t("data.dataset") + at("a", "b")`).inlinePair, 1);
});
