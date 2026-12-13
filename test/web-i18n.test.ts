import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import path from "node:path";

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
