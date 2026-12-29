// UX-03 / UX-04 (#81): static accessibility checks for apps/web. In-house, no axe-core: the Electron suite v05 adds a
// rendered check (a11yScan, tabLabelsClipped, tabFocus) on the real screen.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installFocusSource } from "../apps/web/src/lib/focusSource.ts";
import { tsxFiles, unnamedIconButtons, unnamedSelects, type JsxTag } from "./web-a11y-scan.ts";

const src = path.resolve("apps/web/src");
const files = tsxFiles(src);
const where = (t: JsxTag) => `${path.relative(src, t.file).split(path.sep).join("/")}:${t.line}`;

test("UX-03: every <select> in apps/web has an accessible name [US-132]", () => {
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
        // 14+: C12 shapes. Flagged: a symbol in each branch, a symbol in a span or svg, an icon after a condition,
        // an empty label, a wrapper component, a branch that shows only a symbol.
        `<button onClick={x}>{open ? "▾" : "▸"}</button>`,
        `<button><span className="x">×</span></button>`,
        `<button><svg viewBox="0 0 1 1"><path d="M0 0" /></svg></button>`,
        `<button>{busy && <Spin />}<X /></button>`,
        `<button aria-label="">✕</button>`,
        `<IconButton onClick={close}>×</IconButton>`,
        `<button>{busy ? "…" : "Run"}</button>`,
        `<select aria-label={""}><option /></select>`,
        // 22+: not flagged: text the scanner cannot see, text in a span, text in both branches.
        `<button>{open ? t("a11y.close") : "▸"}</button>`,
        `<button><span>Save</span></button>`,
        `<button>{open ? "Hide" : "Show"}</button>`,
        `<GalleryButton kind="manuscript" />`,
      ].join("\n"),
    );
    assert.deepEqual(
      unnamedSelects([file]).map(t => t.line),
      [1, 21],
    );
    assert.deepEqual(
      unnamedIconButtons([file])
        .map(t => t.line)
        .sort((a, b) => a - b),
      [5, 6, 13, 14, 15, 16, 17, 18, 19, 20],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("UX-03: keyboard focus keeps its ring; only pointer focus drops it (CSS)", () => {
  const css = fs.readFileSync(path.join(src, "styles/app.css"), "utf8").replace(/\/\*[^]*?\*\//g, "");
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({
    // Split on top-level commas only, so :is(a, b) stays one selector.
    selectors: m[1].split(/,(?![^()]*\))/).map(x => x.trim().replace(/\s+/g, " ")),
    body: m[2],
  }));
  const has = (selector: string, body: RegExp) => rules.some(r => r.selectors.includes(selector) && body.test(r.body));
  assert.ok(has("select:focus-visible", /outline:\s*2px/), "the shared :focus-visible outline rule exists");
  // A rule that removes the outline on focus must be limited to pointer focus: :not(:focus-visible) (selects, buttons)
  // or the recorded focus source (text fields, lib/focusSource.ts). The composer textarea is the one exception: the
  // island around it carries the ring (checked below).
  const pointerOnly = (x: string) => x.endsWith(":not(:focus-visible)") || x.startsWith('html[data-focus="pointer"] ');
  const cancels = rules
    .filter(r => /outline:\s*(none|0)\b/.test(r.body))
    .flatMap(r => r.selectors)
    .filter(x => /(^|\s)(input|select|textarea|button)(\[[^\]]*\])?:focus\b/.test(x) && !pointerOnly(x))
    .filter(x => x !== ".composer-island textarea:focus");
  assert.deepEqual(cancels, [], "drop the outline only for pointer focus");
  for (const field of ["input", "textarea"])
    assert.ok(
      has(`html[data-focus="pointer"] ${field}:focus`, /outline:\s*none/),
      `${field}: mouse focus looks as before`,
    );
  assert.ok(
    has('html:not([data-focus="pointer"]) .composer-island:has(textarea:focus-visible)', /outline:\s*2px/),
    "the composer island shows a ring for keyboard focus of its textarea, not for a click",
  );
  // C2/C5: fields that fill a container which clips overflow draw the ring inside their box.
  assert.ok(has(".palette-modal input:focus-visible", /outline-offset:\s*-2px/), "palette input ring is inset");
  assert.ok(
    has(".acp-modal-form :is(input, select, textarea):focus-visible", /outline-offset:\s*-2px/),
    "custom ACP dialog ring is inset",
  );
});

test("UX-03: the focus source is keyboard until a pointer press, and is taken when focus moves", () => {
  // A minimal target (Node's EventTarget does not remove capture listeners the way browsers do).
  const listeners = new Map<string, Set<() => void>>();
  const target = {
    addEventListener: (type: string, fn: () => void) =>
      void listeners.set(type, (listeners.get(type) ?? new Set()).add(fn)),
    removeEventListener: (type: string, fn: () => void) => void listeners.get(type)?.delete(fn),
  } as unknown as EventTarget;
  const root = { dataset: {} as DOMStringMap };
  const stop = installFocusSource(target, root);
  const fire = (type: string) => listeners.get(type)?.forEach(fn => fn());
  fire("focusin");
  assert.equal(root.dataset.focus, "keyboard", "autofocus before any input shows the ring");
  fire("pointerdown");
  fire("focusin");
  assert.equal(root.dataset.focus, "pointer", "a click into a field");
  fire("keydown");
  assert.equal(root.dataset.focus, "pointer", "typing in the clicked field keeps its look");
  fire("focusin");
  assert.equal(root.dataset.focus, "keyboard", "Tab or a shortcut that moves focus");
  fire("pointerdown");
  fire("focusin");
  assert.equal(root.dataset.focus, "pointer", "a script that focuses a field right after a click");
  stop();
  fire("keydown");
  fire("focusin");
  assert.equal(root.dataset.focus, "pointer", "stopped");
});

test("FUN-04: the window does not show the notebook trace that ships with the app as if it were of the project", () => {
  const asks = fs
    .readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter(file => /\.tsx?$/.test(file))
    .filter(file => /project\.notebook|fixtures\//.test(fs.readFileSync(path.join(src, file), "utf8")));
  assert.deepEqual(asks, []);
  const inspector = fs.readFileSync(path.join(src, "components/RightInspector.tsx"), "utf8");
  assert.ok(inspector.includes('data-testid="notebook-expand"'));
  const desk = fs.readFileSync(path.join(src, "components/ScientificWorkspace.tsx"), "utf8");
  assert.ok(desk.includes('data-testid="notebook-center"'));
  assert.ok(desk.includes("pid && client ? requestsOf(client, pid) : undefined"));
  const preview = fs.readFileSync(path.join(src, "components/NotebookInspection.tsx"), "utf8");
  assert.match(preview, /data-testid=\{view \? "notebook-inspection" : "notebook-empty"\}/);
  assert.doesNotMatch(preview, /dangerouslySetInnerHTML|\.innerHTML|<iframe/);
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
