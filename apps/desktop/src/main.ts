import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme } from "electron";
import * as fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureHost, readHostConnectionInfo } from "../../server/src/index.ts";

if (process.env.ADEPT_PROFILE) {
  app.setPath("userData", process.env.ADEPT_PROFILE);
}

const initialProject = path.resolve(
  process.env.ADEPT_PROJECT || path.join(app.getPath("userData"), "research"),
);
const page = fileURLToPath(new URL("./web/index.html", import.meta.url));
const preload = fileURLToPath(new URL("./preload.cjs", import.meta.url));
const probe = process.env.ADEPT_PROBE_FILE;

function stage(name: string) {
  if (probe) fs.appendFileSync(probe + ".stage", name + "\n");
}

let win: BrowserWindow | null = null;
let bootstrapPromise: Promise<{
  wsUrl: string;
  token: string;
  initialProject: string;
  clientKind: "desktop";
  platform: string;
  probeMode?: string;
}> | null = null;

async function resolveHostBootstrap() {
  if (process.env.ADEPT_WS_URL && process.env.ADEPT_HOST_TOKEN) {
    return {
      wsUrl: process.env.ADEPT_WS_URL,
      token: process.env.ADEPT_HOST_TOKEN,
      initialProject,
      clientKind: "desktop" as const,
      platform: process.platform,
      ...(process.env.ADEPT_PROBE_MODE ? { probeMode: process.env.ADEPT_PROBE_MODE } : {}),
    };
  }
  const hostDir = await ensureHost(process.env.ADEPT_HOST_DIR);
  const info = readHostConnectionInfo(hostDir);
  return {
    wsUrl: info.wsUrl,
    token: info.token,
    initialProject,
    clientKind: "desktop" as const,
    platform: process.platform,
    ...(process.env.ADEPT_PROBE_MODE ? { probeMode: process.env.ADEPT_PROBE_MODE } : {}),
  };
}

ipcMain.handle("desktop:bootstrap", async event => {
  if (!win || event.sender !== win.webContents) throw Error("Unauthorized bootstrap caller");
  bootstrapPromise ??= resolveHostBootstrap();
  return await bootstrapPromise;
});

ipcMain.handle("desktop:pick-project", async event => {
  if (!win || event.sender !== win.webContents) throw Error("Unauthorized picker caller");
  const res = await dialog.showOpenDialog(win, { properties: ["openDirectory", "createDirectory"] });
  return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
});

ipcMain.handle("desktop:set-titlebar-theme", async (event, theme: "dark" | "light") => {
  if (!win || event.sender !== win.webContents) throw Error("Unauthorized theme caller");
  try {
    nativeTheme.themeSource = theme === "light" ? "light" : "dark";
    win.setTitleBarOverlay?.({
      color: theme === "light" ? "#ffffff" : "#12151c",
      symbolColor: theme === "light" ? "#141824" : "#edf1f8",
      height: 44,
    });
  } catch {}
});

ipcMain.handle("desktop:trial-end", async (event, data) => {
  if (!probe || !win || event.sender !== win.webContents) throw Error("No active trial");
  stage("Trial completed");
  const metrics = app.getAppMetrics().map(({ type, memory }) => ({ type, kib: memory.workingSetSize }));
  fs.writeFileSync(probe, JSON.stringify({ ...(data as object), metrics }));
  for (let i = 0; i < 300 && !fs.existsSync(probe + ".ack"); i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  stage("Observer acknowledged");
  setImmediate(() => win?.close());
});

// Closing the window exits only the thin UI shell; apps/server stays alive in background.
app.on("window-all-closed", () => app.quit());

app
  .whenReady()
  .then(async () => {
    stage("Electron ready");
    nativeTheme.themeSource = "dark";
    if (process.platform !== "darwin") {
      Menu.setApplicationMenu(null);
    }
    bootstrapPromise = resolveHostBootstrap();
    await bootstrapPromise;

    win = new BrowserWindow({
      width: 1360,
      height: 860,
      minWidth: 820,
      minHeight: 520,
      backgroundColor: "#0c0e13",
      autoHideMenuBar: true,
      titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
      ...(process.platform !== "darwin"
        ? { titleBarOverlay: { color: "#12151c", symbolColor: "#edf1f8", height: 44 } }
        : {}),
      webPreferences: {
        preload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    win.webContents.on("will-navigate", event => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.once("closed", () => {
      if (probe) fs.writeFileSync(probe + ".closed", "");
      win = null;
    });
    win.webContents.on("render-process-gone", (_event, details) => stage("Renderer exited " + details.reason));
    win.webContents.on("preload-error", (_event, _file, error) => stage("Preload error " + error.message));
    await win.loadFile(page);
    stage("Web workbench loaded");
    if (probe) {
      win.show();
      win.focus();
    }
  })
  .catch(error => {
    if (probe) fs.writeFileSync(probe, JSON.stringify({ error: String(error) }));
    console.error(error);
    app.exit(1);
  });
