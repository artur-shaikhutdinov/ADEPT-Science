import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  countInlineLocale,
  inlineLocaleByFile,
  INLINE_LOCALE_KINDS,
  type InlineLocaleCounts,
} from "./web-inline-locale.ts";
import {
  bindingStatus,
  citationField,
  manuscriptAction,
  manuscriptIssue,
  snapshotSourceState,
} from "../apps/web/src/lib/paperLabels.ts";
import type { Translate } from "../apps/web/src/i18n/index.ts";

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
}

test("apps/web EN and RU i18n catalogs have 100% key and placeholder parity [US-130]", () => {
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

test("UX-08: no text of the window promises something for a milestone of the plan, such as V-06", () => {
  for (const locale of ["en", "ru"]) {
    const catalog = JSON.parse(fs.readFileSync(path.resolve(`apps/web/src/i18n/${locale}.json`), "utf8"));
    const promises = Object.entries<string>(catalog).filter(([, text]) => /\bV-0\d/.test(text));
    assert.deepEqual(promises, [], locale);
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
const INLINE_LOCALE_BASELINE: Record<string, Partial<InlineLocaleCounts>> = {};

test("UX-10: inline-locale strings never grow, per file (ratchet)", () => {
  const actual = inlineLocaleByFile(path.resolve("apps/web/src"));
  const problems: string[] = [];
  for (const file of new Set([...Object.keys(actual), ...Object.keys(INLINE_LOCALE_BASELINE)])) {
    for (const kind of INLINE_LOCALE_KINDS) {
      const now = actual[file]?.[kind] ?? 0;
      const allowed = INLINE_LOCALE_BASELINE[file]?.[kind] ?? 0;
      if (now > allowed) problems.push(`${file}: ${kind} ${now} > ${allowed}; put the text in en.json/ru.json`);
      if (now < allowed) problems.push(`${file}: ${kind} went down to ${now}; lower the baseline from ${allowed}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("UX-10: the inline-locale counter sees each form, also across lines, and skips className toggles", () => {
  const n = (src: string) => countInlineLocale(src);
  assert.deepEqual(n(`label: locale === "ru" ? "Да" : "Yes"`), {
    localeTernary: 1,
    ruTernary: 0,
    inlinePair: 0,
    cyrillic: 1,
  });
  assert.equal(n(`{props.locale === "ru"\n  ? "Импорт"\n  : "Import"}`).localeTernary, 1);
  assert.equal(n(`className={props.locale === "ru" ? "active" : ""}`).localeTernary, 0);
  // The ProvenanceGraph form this change removed: a ternary on locale over a hardcoded RU map.
  const map = `const m = { question: "Вопрос", run: "Запуск" };\nreturn locale === "ru" ? m[kind] : kind;`;
  assert.deepEqual(n(map), { localeTernary: 1, ruTernary: 0, inlinePair: 0, cyrillic: 2 });
  assert.equal(n(`locale === "en" ? "Save" : "Сохранить"`).localeTernary, 1);
  assert.equal(n(`locale !== "ru" ? "Save" : "Сохранить"`).localeTernary, 1);
  assert.equal(n(`({ ru: "Да", en: "Yes" })[locale]`).cyrillic, 1);
  assert.equal(n(`isRu ? "Да" : "Yes"`).ruTernary, 1);
  assert.equal(n(`{locale === "ru" ? <b>Да</b> : <b>Yes</b>}`).cyrillic, 1);
  assert.equal(n(`{ru ? "Сохранить" : "Save"} {ru\n ? "a" : "b"} x?.ru ?? y`).ruTernary, 2);
  assert.equal(n(`t("Данные", "Data") + t("data.dataset") + at("a", "b")`).inlinePair, 1);
  assert.equal(n(`// русский комментарий\nconst url = "https://example.org"; /* и тут */`).cyrillic, 0);
});

test("UX-10: the ratchet reports a file whose only inline text is Russian, such as a lookup map", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-i18n-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, "Map.tsx"),
    `export const yes = (locale: "ru" | "en") => ({ ru: "Да", en: "Yes" })[locale];\n`,
  );
  fs.writeFileSync(
    path.join(dir, "Clean.tsx"),
    `export const yes = (t: (k: string) => string) => t("common.yes"); // да\n`,
  );
  assert.deepEqual(inlineLocaleByFile(dir), {
    "Map.tsx": { localeTernary: 0, ruTernary: 0, inlinePair: 0, cyrillic: 1 },
  });
});

test("UX-10: every manuscript code of the host has a text in EN and RU, and an unknown code stays visible", () => {
  const host = fs.readFileSync(path.resolve("apps/server/src/paper.ts"), "utf8").replace(/\r\n/g, "\n");
  const codes = (src: string, re: RegExp) => [...new Set([...src.matchAll(re)].map(m => m[1]!))];
  const policy = host.match(/\nfunction status\([^]*?\n\}\n/)![0];
  const statuses = [...codes(policy, /(?:return|\?|:) "([a-z_]+)"/g), "proposal_pending"];
  assert.ok(host.includes('"proposal_pending"') && statuses.length === 10, statuses.join());
  // Quoted codes in capitals: the direct issues and the ones collected for a live comparison.
  const issues = codes(host, /(?:issue|failures\.add)\([^)]*?"([A-Z_]+)"/g);
  issues.push(...codes(host, /issue\([^)]*: "([A-Z_]+)"\)/g));
  assert.ok(issues.length >= 10, issues.join());
  const actions = codes(host, /"(Manuscript[A-Za-z]+)"/g);
  assert.equal(actions.length, 6, actions.join());
  for (const locale of ["en", "ru"]) {
    const texts = JSON.parse(fs.readFileSync(path.resolve(`apps/web/src/i18n/${locale}.json`), "utf8"));
    const t: Translate = key => {
      assert.ok(texts[key], key);
      return texts[key];
    };
    const check = (show: (t: Translate, code: string) => string, list: string[]) => {
      for (const code of list) assert.notEqual(show(t, code), code, `${locale}: ${code}`);
      for (const code of ["NEW_CODE", "constructor"]) assert.equal(show(t, code), code);
    };
    check(bindingStatus, statuses);
    check(snapshotSourceState, statuses);
    check(manuscriptIssue, [...issues, ...statuses.map(s => s.toUpperCase())]);
    check(manuscriptAction, actions);
    check(citationField, ["title", "authors", "year", "journal", "doi", "url"]);
  }
});
