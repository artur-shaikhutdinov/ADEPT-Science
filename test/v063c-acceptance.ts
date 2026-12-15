import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { ensureHost, readHostConnectionInfo } from "../apps/server/src/index.ts";
import { desktop, hostCall } from "./desktop-fixture.ts";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-science-c-"));
const hostDir = path.join(tmp, "host");
await ensureHost(hostDir);
try {
  await hostCall(hostDir, "host.sample.open");
  const info = readHostConnectionInfo(hostDir)!;
  const win = await desktop(path.join(tmp, "profile"), path.join(hostDir, "samples", "oscillator"), tmp, {
    hostDir,
    wsUrl: info.wsUrl,
    token: info.token,
  });
  try {
    await win.state((s) => s.cards === 4, "four attempts");
    for (const id of ["R2", "CAL1"]) {
      await win.run("click", "evidence-btn-" + id);
      await win.state(
        (s) => s.plots > 0 && (id === "R2" || s.scienceText?.includes("RMSE")),
        "interactive " + id,
      );
      await win.run("clickSelector", "[data-sci=table]");
      await win.state((s) => s.gridRows > 0, "indexed rows " + id);
      await win.run("clickSelector", "[data-sci=figure]");
      await win.state((s) => s.plots > 0, "return to chart " + id);
      console.log("PASS", id);
    }
  } finally {
    await win.close();
  }
} finally {
  await hostCall(hostDir, "host.shutdown");
  fs.rmSync(tmp, { force: true, recursive: true, maxRetries: 10, retryDelay: 300 });
}
