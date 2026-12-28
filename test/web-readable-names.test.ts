// The names that a window shows for links and chats, drawn without a browser (UX-09).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { buildSync } from "esbuild";
import type { Locale, Translate } from "../apps/web/src/i18n/index.ts";
import type { SampleKind } from "../packages/contracts/src/browser.ts";
import { chatTitle } from "../apps/web/src/lib/chatTitle.ts";
import { formatProjectDisplayName } from "../apps/web/src/lib/projectDisplay.ts";

type Parts = {
  body: (props: { t: Translate; text: string }) => string;
  translate: (locale: Locale, ...rest: Parameters<Translate>) => string;
};

const { body, translate }: Parts = (() => {
  const { outputFiles } = buildSync({
    stdin: {
      contents: `
        import React from "react";
        import { renderToStaticMarkup } from "react-dom/server";
        import { RichMessageBody } from "./apps/web/src/components/RichMessageBody.tsx";
        export { translate } from "./apps/web/src/i18n/index.ts";
        export const body = props => renderToStaticMarkup(React.createElement(RichMessageBody, props));`,
      resolveDir: path.resolve("."),
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
  });
  const module = { exports: {} as Parts };
  new Function("module", "exports", "require", outputFiles[0]!.text)(
    module,
    module.exports,
    createRequire(import.meta.url),
  );
  return module.exports;
})();

const inLanguage =
  (locale: Locale): Translate =>
  (key, vars) =>
    translate(locale, key, vars);

test("a link of an answer has a readable label, and its markup in the tooltip", () => {
  const text = 'See <run:R2/>, <run id="CAL1"/>, <claim:period/> and <binding:oscillator.period/>.';
  const labels = (locale: Locale) =>
    [...body({ t: inLanguage(locale), text }).matchAll(/title="([^"]+)"[^>]*>([^<]+)</g)].map(m => [m[2], m[1]]);
  assert.deepEqual(labels("en"), [
    ["Run R2", "&lt;run:R2/&gt;"],
    ["Run CAL1", "&lt;run:CAL1/&gt;"],
    ["Claim period", "&lt;claim:period/&gt;"],
    ["Binding oscillator.period", "&lt;binding:oscillator.period/&gt;"],
  ]);
  assert.deepEqual(
    labels("ru").map(([label]) => label),
    ["Запуск R2", "Запуск CAL1", "Утверждение period", "Привязка oscillator.period"],
  );
});

test("a tutorial project has the name of its card everywhere, and any other one that of its folder (FUN-05)", () => {
  const samples = path.join("C:\\host", "samples");
  const project = (root: string, sampleKind?: SampleKind) => ({ projectId: root, root, sampleKind });
  const projects = [
    project(`${samples}\\oscillator`, "oscillator"),
    project(`${samples}\\scientific-artifact-gallery`, "gallery"),
    project(`${samples}\\linked-manuscript-lab`, "manuscript"),
    // A folder of the user, which only has the same name.
    project("C:\\work\\oscillator"),
    project("C:\\work\\damping"),
  ];
  const names = (locale: Locale) => projects.map(p => formatProjectDisplayName(inLanguage(locale), p.root, projects));
  const own = ["work/oscillator", "damping"];
  assert.deepEqual(names("en"), ["Oscillator and calibration", "Scientific Workbench", "Linked manuscript", ...own]);
  assert.deepEqual(names("ru"), ["Осциллятор и калибровка", "Исследовательский стенд", "Связанная рукопись", ...own]);
});

test("the first chat of a project has a name in both languages, and a name of the user is never changed", () => {
  const title = "Research Session";
  assert.equal(chatTitle(inLanguage("en"), { title, titleIsDefault: true }), "Research Session");
  assert.equal(chatTitle(inLanguage("ru"), { title, titleIsDefault: true }), "Сеанс исследования");
  // Of the user, or saved by an older version, which does not say whose it is.
  assert.equal(chatTitle(inLanguage("ru"), { title }), "Research Session");
});
