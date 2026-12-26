// The card of a unit check in the chat shows what the science worker has found, and why a check failed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { ScienceWorkerClient } from "../packages/science/src/index.ts";
import type { unitsCardText as UnitsCardText } from "../apps/web/src/lib/unitsCard.ts";
import type { Locale, Translate } from "../apps/web/src/i18n/index.ts";

type Parts = {
  unitsCardText: typeof UnitsCardText;
  translate: (locale: Locale, ...args: Parameters<Translate>) => string;
};

/** The texts are JSON files, which Node does not import without an attribute. */
const { unitsCardText, translate }: Parts = (() => {
  const { outputFiles } = buildSync({
    stdin: {
      contents: `
        export * from "./apps/web/src/lib/unitsCard.ts";
        export * from "./apps/web/src/i18n/index.ts";
      `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    format: "cjs",
    write: false,
  });
  const module = { exports: {} as Parts };
  new Function("module", "exports", outputFiles[0].text)(module, module.exports);
  return module.exports;
})();

test("the units card shows what the worker returns [US-061]", async () => {
  const worker = new ScienceWorkerClient();
  const [passed, scale, dimension] = await Promise.all([
    // As the window asks.
    worker.checkUnits({ massKg: 1, stiffnessNm: 9 }),
    worker.checkUnits({ massKg: 1, stiffnessNm: 9, trajectoryUnit: "millimeter" }),
    worker.checkUnits({ massKg: 1, stiffnessNm: 9, stiffnessUnit: "newton" }),
  ]);
  const card = (locale: Locale, units: typeof passed) => {
    const { key, params } = unitsCardText(units);
    return translate(locale, key, params);
  };
  assert.equal(card("en", passed), "T = 2.094395 second · dimension [time] · trajectory in meter, expected meter");
  assert.equal(card("ru", passed), "T = 2.094395 second · размерность [time] · траектория в meter, ожидается meter");
  // A failed check shows no result: the period of the first one is a number like any other.
  assert.equal(scale.passed, false);
  const why = "`Trajectory unit 'millimeter' scales by 0.001 relative to 'meter'`";
  assert.equal(card("en", scale), "Check failed: " + why);
  assert.equal(card("ru", scale), "Проверка не пройдена: " + why);
  assert.equal(dimension.passed, false);
  // Outside of code the chat would take the stars for bold text.
  assert.match(card("en", dimension), /^Check failed: `Cannot convert from .* \*\* 0\.5.* to 'second' \(\[time\]\)`$/);
});
