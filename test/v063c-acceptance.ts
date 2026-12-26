// @story US-050, US-062, US-064, US-140
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { ensureHost, readHostConnectionInfo } from "../apps/server/src/index.ts";
import { desktop, hostCall, removeTestDir } from "./desktop-fixture.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
process.env.ADEPT_TEST_DOWNLOADS = "yes";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-science-c-"));
const hostDir = path.join(tmp, "host");
await ensureHost(hostDir);
let failed = true;
try {
  await hostCall(hostDir, "host.sample.open");
  const info = readHostConnectionInfo(hostDir)!;
  const win = await desktop(path.join(tmp, "profile"), path.join(hostDir, "samples", "oscillator"), tmp, {
    hostDir,
    wsUrl: info.wsUrl,
    token: info.token,
  });
  try {
    await win.state(s => s.cards === 4, "four attempts");
    for (const id of ["R2", "CAL1"]) {
      await win.run("click", "evidence-btn-" + id);
      await win.state(s => s.plots > 0 && (id === "R2" || s.scienceText?.includes("RMSE")), "interactive " + id);
      await win.run("clickSelector", "[data-sci=table]");
      await win.state(s => s.gridRows > 0, "indexed rows " + id);
      await win.run("clickSelector", "[data-sci=figure]");
      await win.state(s => s.plots > 0, "return to chart " + id);
      if (id === "R2") {
        await win.run("click", "plot-export");
        await win.run("click", "plot-export-pdf");
        const folder = path.join(
          tmp,
          fs.readdirSync(tmp).find(f => f.startsWith("driver-"))!,
        );
        let name: string | undefined;
        // Usually within a second, but a macOS runner once needed 15 s (#127). So the log says how long it took.
        const started = performance.now();
        while (performance.now() - started < 60_000) {
          name = fs
            .readdirSync(folder)
            .find(f => f.endsWith(".pdf") && fs.existsSync(path.join(folder, f + ".provenance.json")));
          if (name) break;
          await pause(100);
        }
        const seconds = ((performance.now() - started) / 1000).toFixed(1);
        const files = fs.readdirSync(folder).filter(f => !/^\d+\.json/.test(f));
        assert.ok(name, `no PDF with provenance after ${seconds} s, only ${files.join(", ") || "nothing"}`);
        assert.equal(name, "График 1.pdf");
        assert.equal(fs.readFileSync(path.join(folder, "save-dialogs.txt"), "utf8").trim().split("\n").length, 1);
        assert.equal(JSON.parse(fs.readFileSync(path.join(folder, name + ".provenance.json"), "utf8")).file, name);
        const file = path.join(folder, name),
          pdf = fs.readFileSync(file);
        assert.match(pdf.toString("latin1"), /^%PDF-/);
        assert.equal(pdf.toString("latin1").match(/\/Type\s*\/Page\b/g)?.length, 1);
        assert.equal(
          JSON.parse(fs.readFileSync(file + ".provenance.json", "utf8")).sha256,
          createHash("sha256").update(pdf).digest("hex"),
        );
        console.log(`PASS PDF and provenance after ${seconds} s`);
      }
      console.log("PASS", id);
    }
  } finally {
    await win.close();
  }
  failed = false;
} finally {
  await hostCall(hostDir, "host.shutdown");
  removeTestDir(tmp, failed);
}
