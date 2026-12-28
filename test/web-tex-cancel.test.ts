// The window cancels a PDF that it makes itself: the preview, or the export "Folder + PDF". The host has one TeX run for a
// project and `tex.cancel` ends it; the engine is replaced here, as in host-manuscript.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { buildSync } from "esbuild";
import type { PaperFolderExport as Export } from "../apps/web/src/components/PaperFolderExport.tsx";
import type { Locale, translate as Translate } from "../apps/web/src/i18n/index.ts";
import { startTexRun, TexCancelled } from "../apps/web/src/lib/texRun.ts";
import { runTex, useTexRuns } from "../apps/web/src/store/texRuns.ts";
import { compiled, engine } from "./tex-stub.ts";

registerHooks({
  resolve: (name, context, next) =>
    name.endsWith("/texRuntime.ts")
      ? next("./tex-stub.ts", { ...context, parentURL: import.meta.url })
      : next(name, context),
});
const { dataHost } = await import("./data-fixture.ts");

const never = () => assert.fail("nobody asked for a cancel");

test("a run without a cancel ends as it does by itself", async () => {
  assert.equal(await startTexRun(never, async () => "pdf").result, "pdf");
  await assert.rejects(startTexRun(never, () => Promise.reject(new Error("TeX failed"))).result, /^Error: TeX failed$/);
});

test("a cancel before the run has begun is repeated until it has, and then the result is a cancel", async () => {
  const work = Promise.withResolvers<string>();
  let asked = 0;
  const run = startTexRun(
    async () => {
      const cancelled = ++asked === 3;
      if (cancelled) work.reject(new Error("TeX cancelled"));
      return { cancelled };
    },
    () => work.promise,
  );
  // A second click does not ask twice.
  const clicks = [run.cancel(), run.cancel()];
  await assert.rejects(run.result, TexCancelled);
  await Promise.all(clicks);
  assert.equal(asked, 3);
});

test("the run may fail before the answer to the cancel arrives", async () => {
  const work = Promise.withResolvers<string>();
  const answer = Promise.withResolvers<{ cancelled: boolean }>();
  const run = startTexRun(
    () => answer.promise,
    () => work.promise,
  );
  void run.cancel();
  work.reject(new Error("TeX cancelled"));
  setTimeout(() => answer.resolve({ cancelled: true }), 50);
  await assert.rejects(run.result, TexCancelled);
});

test("a cancel that comes too late changes nothing, and stops asking", async () => {
  const work = Promise.withResolvers<string>();
  let asked = 0;
  const run = startTexRun(
    async () => (asked++, { cancelled: false }),
    () => work.promise,
  );
  const click = run.cancel();
  work.resolve("saved");
  assert.equal(await run.result, "saved");
  await click;
  await pause(300);
  assert.equal(asked, 1);
});

test("if the cancel itself fails, the click reports it, the run goes on, and the next click asks again", async () => {
  const work = Promise.withResolvers<string>();
  let asked = 0;
  const run = startTexRun(
    async () => {
      if (++asked === 1) throw new Error("No connection");
      work.reject(new Error("TeX cancelled"));
      return { cancelled: true };
    },
    () => work.promise,
  );
  await assert.rejects(run.cancel(), /No connection/);
  await run.cancel();
  await assert.rejects(run.result, TexCancelled);
});

test("the window knows the run of a project until it ends, whatever view is shown (#206)", async () => {
  const runs = () => useTexRuns.getState();
  const work = Promise.withResolvers<string>();
  let asked = 0;
  const cancelRun = async () => {
    asked++;
    work.reject(new Error("TeX cancelled"));
    return { cancelled: true };
  };
  const first = runTex("A", { manuscriptId: "m", for: "draft" }, cancelRun, () => work.promise);
  const other = Promise.withResolvers<string>();
  const second = runTex("B", { manuscriptId: "m", for: "preview" }, never, () => other.promise);
  assert.deepEqual([runs().A.manuscriptId, runs().A.for, runs().B.for], ["m", "draft", "preview"]);
  // A view that is shown later has the same way to cancel it.
  await Promise.all([assert.rejects(first, TexCancelled), runs().A.cancel()]);
  assert.deepEqual([asked, Object.keys(runs())], [1, ["B"]]);
  other.resolve("pdf");
  assert.equal(await second, "pdf");
  assert.deepEqual(runs(), {});
});

for (const moment of ["while the user still chooses the folder", "while TeX works"])
  test(`an export cancelled ${moment} leaves nothing behind, and the project closes`, async t => {
    t.after(() => ((engine.work = () => {}), (compiled.length = 0)));
    const { ipc, ws, base, project } = await dataHost(t);
    const id = { manuscriptId: "m" };
    const document = { title: "Study", text: "" };
    await ipc.call("manuscript.document.create", { ...id, expectedRevision: 0, document }, { requestId: "document" });
    const { revision, baseDigest } = await ipc.call("manuscript.document.get", id);
    const dest = path.join(base, "paper");
    const files = fs.readdirSync(base);
    const events = project.events.length;
    const started = Promise.withResolvers<void>();
    engine.work = () => {
      const { signal } = compiled.at(-1)!;
      started.resolve();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("TeX cancelled"))));
    };
    const chosen = Promise.withResolvers<void>();
    const params = { ...id, expectedRevision: revision, baseDigest, dest, includePdf: true };
    // As in the desktop app: the window cancels over its WebSocket, and the main process exports over IPC.
    const run = startTexRun(
      () => ws.call("tex.cancel") as Promise<{ cancelled: boolean }>,
      () => chosen.promise.then(() => ipc.call("manuscript.export", params, { requestId: "export" })),
    );
    const cancelled = assert.rejects(run.result, TexCancelled);
    if (moment === "while TeX works") {
      chosen.resolve();
      await started.promise;
      void run.cancel();
    } else {
      void run.cancel();
      await pause(50);
      chosen.resolve();
    }
    await cancelled;
    assert.deepEqual(fs.readdirSync(base), files);
    assert.equal(project.events.length, events);
    assert.deepEqual(await ipc.call("host.projects.close"), { closed: project.projectId });
  });

type Parts = { PaperFolderExport: typeof Export; translate: typeof Translate };
/** The component is TSX, which Node does not read. It has no hooks, so a call gives its elements. */
const { PaperFolderExport, translate }: Parts = (() => {
  const { outputFiles } = buildSync({
    stdin: {
      contents: `
        export { PaperFolderExport } from "./apps/web/src/components/PaperFolderExport.tsx";
        export { translate } from "./apps/web/src/i18n/index.ts";`,
      resolveDir: path.resolve("."),
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
  });
  const module = { exports: {} };
  new Function("module", "exports", "require", outputFiles[0]!.text)(
    module,
    module.exports,
    createRequire(import.meta.url),
  );
  return module.exports as Parts;
})();

type Button = { type: string; props: { disabled?: boolean; onClick: () => void; children: unknown } };
const buttons = (locale: Locale, props: Partial<Parameters<typeof Export>[0]> = {}) => {
  const part = PaperFolderExport({
    t: (key, vars) => translate(locale, key, vars),
    disabled: false,
    texBusy: false,
    publish: () => {},
    ...props,
  });
  return ((part.props as { children: unknown[] }).children.filter(Boolean) as Button[]).map(({ type, props }) => {
    assert.equal(type, "button", "a real button works by keyboard");
    return { name: [props.children].flat().join(""), disabled: Boolean(props.disabled), click: props.onClick };
  });
};
const names = (...args: Parameters<typeof buttons>) => buttons(...args).map(b => b.name + (b.disabled ? " (off)" : ""));

test("the export has a cancel button with a name of its own, only while it makes a PDF", () => {
  assert.deepEqual(names("en"), ["Folder", "Folder + PDF"]);
  // The preview has the one TeX run of the project.
  assert.deepEqual(names("en", { texBusy: true }), ["Folder", "Folder + PDF (off)"]);
  const clicks: unknown[] = [];
  const running = { disabled: true, cancel: () => clicks.push("cancel"), publish: (pdf: boolean) => clicks.push(pdf) };
  assert.deepEqual(names("en", running), ["Folder (off)", "Folder + PDF (off)", "Cancel export"]);
  assert.deepEqual(names("ru", running), ["Папка (off)", "Папка + PDF (off)", "Отменить экспорт"]);
  for (const { click } of buttons("en", running)) click();
  assert.deepEqual(clicks, [false, true, "cancel"]);
});
