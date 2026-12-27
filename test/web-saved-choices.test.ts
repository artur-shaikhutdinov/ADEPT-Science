import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { readSaved } from "../apps/web/src/lib/readSaved.ts";
import { LAST_CHOICE, loadThreadModelPrefs, saveThreadModelPref } from "../apps/web/src/lib/threadModelPrefs.ts";

// What the user chose is there again when the window opens the next time (R4, #64).

let saved: Record<string, string>;
beforeEach(() => {
  saved = {};
  const localStorage = {
    getItem: (key: string) => saved[key] ?? null,
    setItem: (key: string, value: string) => void (saved[key] = value),
  };
  Object.assign(globalThis, { window: { localStorage } });
  Object.defineProperty(globalThis, "localStorage", { value: localStorage, configurable: true });
});

test("a choice that was never made, or cannot be read, is the usual one", () => {
  assert.equal(readSaved("theme", "dark"), "dark");
  saved.theme = "light";
  assert.equal(readSaved("theme", "dark"), "light");
  Reflect.deleteProperty(globalThis, "window");
  assert.equal(readSaved("theme", "dark"), "dark");
});

test("each chat has its own agent, and a new one that of the last choice", () => {
  const of = (harnessId: string) => ({ harnessId, modelPin: "", reasoning: "medium", speed: "standard" }) as never;
  saveThreadModelPref("one", of("codex"));
  saveThreadModelPref("two", of("kimi"));
  assert.deepEqual(loadThreadModelPrefs(), { one: of("codex"), two: of("kimi"), [LAST_CHOICE]: of("kimi") });
  for (const key in saved) saved[key] = "broken";
  assert.deepEqual(loadThreadModelPrefs(), {});
});
