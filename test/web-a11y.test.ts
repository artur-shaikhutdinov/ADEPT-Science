// UX-03 / UX-04 (#81): static accessibility checks for apps/web. In-house, no axe-core: the Electron suite v05 adds a
// rendered check (a11yScan, tabLabelsClipped, tabFocus) on the real screen.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tsxFiles, unnamedIconButtons, unnamedSelects, type JsxTag } from "./web-a11y-scan.ts";

const src = path.resolve("apps/web/src");
const files = tsxFiles(src);
const where = (t: JsxTag) => `${path.relative(src, t.file).split(path.sep).join("/")}:${t.line}`;

test("UX-03: every <select> in apps/web has an accessible name", () => {
  assert.ok(files.length > 20, "expected the web components to be scanned");
  assert.deepEqual(unnamedSelects(files).map(where), []);
});

test("UX-03: every icon-only <button> in apps/web has an accessible name", () => {
  assert.deepEqual(
    unnamedIconButtons(files).map(t => `${where(t)} ${t.body.trim().slice(0, 20)}`),
    [],
  );
});

test("UX-03: the scanner flags unnamed controls and accepts named ones", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-a11y-"));
  try {
    const file = path.join(dir, "Sample.tsx");
    fs.writeFileSync(
      file,
      [
        `<select value={a} onChange={e => act({ ...fields(e.target.value) })}><option /></select>`,
        `<select aria-label={t("x")}><option /></select>`,
        `<label>Mode <select value={m}><option /></select></label>`,
        `<select {...props}><option /></select>`,
        `<button onClick={() => close({ ...state })}>✕</button>`,
        `<button onClick={dismiss}>\n  <X size={12} />\n</button>`,
        `<button title={t("a11y.back")}>←</button>`,
        `<button aria-label="Next">→</button>`,
        `<button>{t("common.save")}</button>`,
        `<button>+ rev</button>`,
        `<button>{"×"}</button>`,
      ].join("\n"),
    );
    assert.deepEqual(
      unnamedSelects([file]).map(t => t.line),
      [1],
    );
    assert.deepEqual(
      unnamedIconButtons([file]).map(t => t.line),
      [5, 6, 13],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("UX-03: a plain :focus rule never cancels the :focus-visible ring", () => {
  const css = fs.readFileSync(path.join(src, "styles/app.css"), "utf8").replace(/\/\*[^]*?\*\//g, "");
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ selector: m[1].trim(), body: m[2] }));
  const ring = rules.findIndex(r => /\bselect:focus-visible\b/.test(r.selector) && /outline:\s*2px/.test(r.body));
  assert.ok(ring >= 0, "the shared :focus-visible outline rule exists");
  // The composer textarea is the one exception: the island around it carries the ring (checked below).
  const exempt = ".composer-island textarea:focus";
  const cancels = rules.filter(
    r =>
      r.selector !== exempt &&
      /outline:\s*(none|0)\b/.test(r.body) &&
      r.selector.split(",").some(s => /(^|\s)(input|select|textarea|button):focus\s*$/.test(s.trim())),
  );
  assert.deepEqual(
    cancels.map(r => r.selector),
    [],
    "use :focus:not(:focus-visible) to drop the outline only for pointer focus",
  );
  assert.ok(
    rules.some(r => r.selector.includes(".composer-island:has(textarea:focus-visible)") && /outline:/.test(r.body)),
    "the composer island shows a ring when its textarea has keyboard focus",
  );
});

test("UX-04: inspector tabs take their accessible name from the visible label, not a longer aria-label", () => {
  const inspector = fs.readFileSync(path.join(src, "components/RightInspector.tsx"), "utf8");
  for (const tab of ["evidence", "manuscript", "diff", "graph", "notebook"]) {
    const at = inspector.indexOf(`data-testid="tab-${tab}"`);
    assert.ok(at > 0, `tab-${tab} exists`);
    const open = inspector.lastIndexOf("<button", at);
    const attrs = inspector.slice(open, inspector.indexOf(">", at));
    assert.match(attrs, /title=\{t\(/, `tab-${tab} keeps the full label as a tooltip`);
    assert.doesNotMatch(attrs, /aria-label=/, `tab-${tab} has no aria-label that differs from its visible label`);
  }
  const en = JSON.parse(fs.readFileSync(path.join(src, "i18n/en.json"), "utf8"));
  const ru = JSON.parse(fs.readFileSync(path.join(src, "i18n/ru.json"), "utf8"));
  assert.equal(en["inspector.tabEvidenceShort"], "Results");
  assert.equal(ru["inspector.tabEvidenceShort"], "Итоги");
});
