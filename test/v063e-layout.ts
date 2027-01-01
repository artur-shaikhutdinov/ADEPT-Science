import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { desktop, hostCall } from "./desktop-fixture.ts";
import { ensureHost, readHostConnectionInfo } from "../apps/server/src/index.ts";
const notebook = process.argv.includes("--notebook");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-stand-"));
const host = path.join(dir, "host");
await ensureHost(host);
try {
  const sample = await hostCall(host, "host.sample.open", {
    kind: "manuscript",
  });
  const info = readHostConnectionInfo(host);
  const win = await desktop(path.join(dir, "profile"), sample.root, dir, {
    hostDir: host,
    wsUrl: info.wsUrl,
    token: info.token,
  });
  try {
    await win.state(s => s.cards >= 1, "sample");
    if (notebook) {
      await win.run("click", "tab-notebook");
      await win.state(s => s.notebookEmpty, "Notebook trace");
      const preview = await win.run("previewNotebook");
      assert.ok(preview.math && !preview.unsafe);
      await win.run("click", "notebook-save");
      await win.state(s => s.notebookSaved.includes("v1"), "Notebook saved");
      await win.run("click", "notebook-expand");
      await win.state(s => s.notebookCentered, "Notebook in the center");
      await win.run("click", "notebook-run-toggle");
    } else {
      await win.run("click", "tab-manuscript");
      await win.state(s => s.labReady, "papers");
      await win.run("click", "paper-open-oscillation");
      await win.state(s => s.paperEditor?.includes("3.14159"), "editor");
    }
    fs.mkdirSync(notebook ? "release/v064-layout" : "release/e-layout", { recursive: true });
    let total = 0;
    for (const [lang, theme] of [
      ["en", "dark"],
      ["en", "light"],
      ["ru", "light"],
      ["ru", "dark"],
    ]) {
      if (lang === "ru" && theme === "light") await win.run("click", "lang-ru");
      else if (!(lang === "en" && theme === "dark")) await win.run("click", "theme-toggle");
      for (const [w, h] of [
        [820, 520],
        [1024, 768],
        [1362, 863],
        [1920, 1080],
        [2560, 1440],
      ])
        for (const zoom of [1, 1.5, 2]) {
          const args = [w, h, zoom, lang, theme, notebook];
          const result = await win.run("layoutE", args);
          if (notebook && result.hint) await win.run("click", "narrow-panels-hint-dismiss");
          console.log(JSON.stringify({ args, ...result }));
          assert.equal(result.locale, lang);
          assert.equal(result.theme, theme);
          assert.ok(
            result.editor > 0 && result.page <= 1 && result.overflow <= 1 && result.buttons === 0 && !result.collision,
          );
          total++;
        }
      await win.run("layoutE", [1362, 863, 1, "reset", theme, notebook]);
      if ((await win.run("read")).needsYouCount < 0) await win.run("click", "toggle-left-rail");
    }
    assert.equal(total, 60);
  } finally {
    await win.close();
  }
} finally {
  await hostCall(host, "host.shutdown");
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
}
