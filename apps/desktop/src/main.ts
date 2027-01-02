import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  Notification,
  powerMonitor,
  protocol,
  shell,
  type IpcMainInvokeEvent,
} from "electron";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ServiceError,
  type FileProblem,
  type HostConfigPatch,
  type RpcParamsOf,
} from "../../../packages/contracts/src/index.ts";
import { ensureHost, HostClient, readHostConnectionInfo, resolveHostDir } from "../../server/src/index.ts";
import { APP_ENTRY_URL, APP_SCHEME, APP_SCHEME_PRIVILEGES, appProtocolResponse, wsPortOf } from "./app-protocol.ts";
import {
  APP_USER_MODEL_ID,
  ApprovalToasts,
  bringToFront,
  parseApprovalNotices,
  parseTextScale,
  parseWaiting,
  PRODUCT_NAME,
} from "./approval-notice.ts";
import { answerOf } from "./desktop-answer.ts";
import { HostConnection } from "./host-connection.ts";
import { hostFailureText } from "./host-failure.ts";
import { portableShortcut } from "./portable-shortcut.ts";
import { migrateLegacyStorage } from "./storage-migration.ts";

// Must run before `ready`: the renderer is served from adept://app, not file:// (SEC-02, #49).
protocol.registerSchemesAsPrivileged([{ scheme: APP_SCHEME, privileges: APP_SCHEME_PRIVILEGES }]);

if (process.env.ADEPT_PROFILE) {
  app.setPath("userData", process.env.ADEPT_PROFILE);
}

// Without a packaged build there is no shortcut with this ID; Electron's own default is right then.
if (process.platform === "win32" && app.isPackaged) {
  app.setAppUserModelId(APP_USER_MODEL_ID);
  // Electron adds the shortcut on first use, and Windows drops a notification that comes right after it: do it now.
  void app.whenReady().then(() => {
    const portable = process.env.PORTABLE_EXECUTABLE_FILE;
    const programs = path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs");
    const done =
      portable &&
      portableShortcut(
        {
          read: file => shell.readShortcutLink(file),
          update: (file, to) => shell.writeShortcutLink(file, "update", to),
          exists: fs.existsSync,
        },
        path.join(programs, `${PRODUCT_NAME}.lnk`),
        process.execPath,
        portable,
      );
    Notification.isSupported();
    if (!done) return;
    let tries = 0;
    const timer = setInterval(() => {
      if (done() || ++tries >= 40) clearInterval(timer);
    }, 250);
  });
}

const initialProject = path.resolve(process.env.ADEPT_PROJECT || path.join(app.getPath("userData"), "research"));
// The built apps/web files; only these are reachable through adept://app.
const webRoot = fileURLToPath(new URL("./web/", import.meta.url));
// The one document allowed to call the privileged IPC handlers.
const pageUrl = APP_ENTRY_URL;
const preload = fileURLToPath(new URL("./preload.cjs", import.meta.url));

let resolvedHostDir: string | null = process.env.ADEPT_HOST_DIR ? path.resolve(process.env.ADEPT_HOST_DIR) : null;

function assertTrustedSender(event: IpcMainInvokeEvent, label: string) {
  if (!win || event.sender !== win.webContents) {
    throw new Error(`Unauthorized ${label} caller`);
  }
  if (!event.senderFrame || event.senderFrame !== win.webContents.mainFrame) {
    throw new Error(`Unauthorized ${label} frame`);
  }
  const frameUrl = event.senderFrame.url || "";
  const normalizedFrame = frameUrl.split("#")[0].split("?")[0];
  if (normalizedFrame !== pageUrl) {
    throw new Error(`Unauthorized ${label} document URL`);
  }
}

async function withLocalHostIpc<T>(fn: (client: HostClient) => Promise<T>): Promise<T> {
  const hostDir = resolvedHostDir ?? (await ensureHost(process.env.ADEPT_HOST_DIR));
  resolvedHostDir = hostDir;
  const { client } = await HostClient.connect({ hostDir, transport: "ipc" });
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

let win: BrowserWindow | null = null;

type HostBootstrap = {
  wsUrl: string;
  token: string;
  hostId?: string;
  initialProject: string;
  clientKind: "desktop";
  platform: string;
};

/** The page of the window can connect only to this port, see `appProtocolResponse()`. */
let pagePort = 0;

async function resolveHostBootstrap(last?: HostBootstrap): Promise<HostBootstrap> {
  if (process.env.ADEPT_WS_URL && process.env.ADEPT_HOST_TOKEN) {
    return {
      wsUrl: process.env.ADEPT_WS_URL,
      token: process.env.ADEPT_HOST_TOKEN,
      initialProject,
      clientKind: "desktop" as const,
      platform: process.platform,
    };
  }
  const hostDir = await ensureHost(process.env.ADEPT_HOST_DIR, undefined, undefined, last && wsPortOf(last.wsUrl));
  resolvedHostDir = hostDir;
  const info = readHostConnectionInfo(hostDir);
  return {
    wsUrl: info.wsUrl,
    token: info.token,
    hostId: info.hostId,
    initialProject,
    clientKind: "desktop" as const,
    platform: process.platform,
  };
}

const hostConnection = new HostConnection(resolveHostBootstrap);

ipcMain.handle("desktop:bootstrap", async event => {
  assertTrustedSender(event, "bootstrap");
  return await hostConnection.current();
});

/** Only starts the host. The window gets its address and token as at the start, from `desktop:bootstrap`. */
ipcMain.handle("desktop:next-host", async (event, failedHostId: unknown, byUser: unknown) => {
  assertTrustedSender(event, "next host");
  return await answerOf(async () => {
    await hostConnection.next(String(failedHostId), byUser === true);
    const port = wsPortOf((await hostConnection.current()).wsUrl);
    if (port === pagePort) return;
    // Another program has the port, or another client has started the host. The page has to be loaded for the new one.
    pagePort = port;
    win?.webContents.reload();
    // The page that has asked goes away. It gets no answer, so it does not try a port that it cannot reach.
    await new Promise(() => {});
  });
});

let savingFigure = false;
ipcMain.handle("desktop:save-figure", async (event, format: string, bytes: Uint8Array, metadata) => {
  assertTrustedSender(event, "save figure");
  if (
    savingFigure ||
    !["pdf", "png", "svg", "csv"].includes(format) ||
    !(bytes instanceof Uint8Array) ||
    !bytes.byteLength ||
    bytes.byteLength > 160 * 1024 ** 2
  )
    throw Error("Invalid figure or busy");
  savingFigure = true;
  try {
    const { canceled, filePath } = await dialog.showSaveDialog(win!, {
      defaultPath: "figure-" + Date.now() + "." + format,
      filters: [{ name: format.toUpperCase(), extensions: [format] }],
    });
    if (canceled || !filePath) return "cancelled";
    const target = path.extname(filePath) ? filePath : filePath + "." + format;
    if (path.extname(target).toLowerCase() !== "." + format) return "extension";
    const meta = target + ".provenance.json";
    const json = JSON.stringify(
      { ...metadata, file: path.basename(target), sha256: createHash("sha256").update(bytes).digest("hex") },
      null,
      2,
    );
    // Exclusive creation protects both existing siblings, including on a name collision.
    const created: string[] = [];
    try {
      for (const [name, content] of [
        [target, bytes],
        [meta, json],
      ] as const) {
        const handle = await fs.promises.open(name, "wx");
        created.push(name);
        try {
          await handle.writeFile(content);
        } finally {
          await handle.close();
        }
      }
    } catch (error) {
      await Promise.all(created.map(name => fs.promises.rm(name, { force: true })));
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "exists";
      throw error;
    }
    return "saved";
  } finally {
    savingFigure = false;
  }
});

// A fresh, sandboxed print surface renders the chart without loading any project code.
let printing = false;
ipcMain.handle("desktop:plot-pdf", async (event, svg: string, width: number, height: number) => {
  assertTrustedSender(event, "plot PDF");
  if (
    printing ||
    typeof svg !== "string" ||
    svg.length > 16 * 1024 * 1024 ||
    ![width, height].every(v => Number.isFinite(v) && v >= 5 && v <= 1200)
  )
    throw Error("Invalid PDF dimensions or busy");
  const paper = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
  });
  printing = true;
  try {
    const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>@page{size:${width}mm ${height}mm;margin:0}*{margin:0;padding:0}img{display:block;width:100vw;height:100vh;print-color-adjust:exact}</style><img>`;
    await paper.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
    const src = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
    await paper.webContents.executeJavaScript(
      `(async()=>{const img=document.images[0];img.src=${JSON.stringify(src)};await img.decode();await document.fonts.ready;return true})()`,
    );
    return await paper.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: false,
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
    });
  } finally {
    printing = false;
    paper.destroy();
  }
});
ipcMain.handle("desktop:comparison", (event, projectId: string, md: string, json: string, token?: string) => {
  assertTrustedSender(event, "comparison");
  return answerOf(() => saveComparison(projectId, md, json, token));
});
async function saveComparison(projectId: string, md: string, json: string, token?: string) {
  if (typeof md !== "string" || typeof json !== "string" || md.length + json.length > 16 * 1024 * 1024)
    throw Error("Invalid report");
  const { filePath, canceled } = await dialog.showSaveDialog(win!, {
    defaultPath: "comparison.md",
    filters: [{ name: "Markdown", extensions: ["md"] }],
  });
  if (canceled || !filePath) return "";
  const base = filePath.replace(/\.md$/i, "");
  const created: string[] = [];
  try {
    for (const [ext, content] of [
      [".md", md],
      [".json", json],
    ]) {
      const file = await fs.promises.open(base + ext, "wx");
      created.push(base + ext);
      try {
        await file.writeFile(content);
      } finally {
        await file.close();
      }
    }
    if (token)
      await withLocalHostIpc(client =>
        client.request("comparison.export", { token, dest: base + ".csv" }, { projectId }),
      );
    return "✓";
  } catch (e) {
    await Promise.all(created.map(f => fs.promises.rm(f, { force: true })));
    // The host says the same about the table.
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      const details: FileProblem = {
        fileProblem: "exists",
        file: path.basename(base) + [".md", ".json"][created.length],
      };
      throw new ServiceError("INVALID_REQUEST", "File exists: " + details.file, details);
    }
    throw e;
  }
}
ipcMain.handle(
  "desktop:skill-library",
  (
    event,
    projectId: string,
    command:
      RpcParamsOf<"skill.library">["command"] | { kind: "preview"; id: string; remote?: string; allowCopy: boolean },
  ) => {
    assertTrustedSender(event, "skill-library");
    return answerOf(async () => {
      let next = command;
      if (next.kind === "preview") {
        if (next.remote !== undefined) {
          const trimmed = next.remote.trim();
          if (!/^(?:https|ssh):\/\//i.test(trimmed)) {
            throw new ServiceError(
              "INVALID_REQUEST",
              "Remote skill library URL must use https:// or ssh://; use the folder picker for local repositories",
            );
          }
          next = { ...next, remote: trimmed };
        } else {
          const pick = await dialog.showOpenDialog(win!, { properties: ["openDirectory"] });
          if (pick.canceled || !pick.filePaths[0]) return { kind: "cancelled" } as const;
          next = { kind: "preview", id: next.id, remote: pick.filePaths[0], allowCopy: next.allowCopy };
        }
      }
      return await withLocalHostIpc(client =>
        client.request("skill.library", { command: next as RpcParamsOf<"skill.library">["command"] }, { projectId }),
      );
    });
  },
);
ipcMain.handle(
  "desktop:environment",
  (event, projectId: string, command: RpcParamsOf<"environment.manage">["command"]) => {
    assertTrustedSender(event, "environment");
    return answerOf(async () => {
      if (command.action?.kind === "renv") {
        const pick = await dialog.showOpenDialog(win!, {
          properties: ["openFile"],
          filters: [{ name: "renv.lock", extensions: ["lock"] }],
        });
        if (pick.canceled || !pick.filePaths[0]) return { kind: "cancelled" } as const;
        command = { ...command, action: { kind: "renv", file: pick.filePaths[0] } };
      }
      if (command.action?.kind === "source") {
        const pick = await dialog.showOpenDialog(win!, { properties: ["openDirectory"] });
        if (pick.canceled || !pick.filePaths[0]) return { kind: "cancelled" } as const;
        command = { ...command, action: { kind: "source", directory: pick.filePaths[0] } };
      }
      return withLocalHostIpc(client => client.request("environment.manage", { command }, { projectId }));
    });
  },
);
ipcMain.handle("desktop:library", (event, projectId: string, action: string, params: Record<string, unknown>) => {
  assertTrustedSender(event, "library");
  return answerOf(() => callLibrary(projectId, action, params));
});
async function callLibrary(projectId: string, action: string, params: Record<string, unknown>) {
  const requestId =
    action === "sync.apply" && typeof params.planId === "string" ? "zotero-" + params.planId : randomUUID();
  const meta = { projectId, requestId };
  if (action === "attach") {
    const pick = await dialog.showOpenDialog(win!, {
      properties: ["openFile"],
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (pick.canceled) return null;
    const { citationId, expectedRevision } = params as RpcParamsOf<"library.attachment.import">;
    const input = { citationId, expectedRevision, file: pick.filePaths[0] };
    return withLocalHostIpc(client => client.request("library.attachment.import", input, meta));
  }
  if (action === "publish") {
    const pick = await dialog.showSaveDialog(win!, { defaultPath: "publication-" + params.expectedRevision });
    if (pick.canceled || !pick.filePath) return null;
    if (fs.existsSync(pick.filePath)) throw Error("Choose a new publication folder");
    return withLocalHostIpc(client =>
      client.request(
        "manuscript.export",
        {
          manuscriptId: params.manuscriptId,
          expectedRevision: params.expectedRevision,
          baseDigest: params.baseDigest,
          mode: params.mode,
          includePdf: params.includePdf === true,
          dest: pick.filePath,
        },
        meta,
      ),
    );
  }
  if (action === "connect") {
    const { key } = params;
    if (typeof key !== "string" || !/^[a-zA-Z0-9]{16,128}$/.test(key)) {
      throw new ServiceError("INVALID_REQUEST", "Invalid Zotero key");
    }
    return withLocalHostIpc(client => client.request("zotero.connect", { key }, meta));
  }
  if (
    ![
      "status",
      "search",
      "changes",
      "collections",
      "material.list",
      "pdf.list",
      "pdf.import",
      "sync.preview",
      "sync.apply",
      "sync.cancel",
      "sync.receipt",
    ].includes(action)
  )
    throw Error("Invalid library command");
  return withLocalHostIpc(client => client.requestByName("zotero." + action, params, meta));
}
/** What the window sends, which the host checks: an export, or the dataset whose file has moved. */
type DatasetQuery = Omit<RpcParamsOf<"data.export">, "projectId" | "dest"> & { relink?: boolean };
ipcMain.handle("desktop:dataset", (event, projectId: string, q?: DatasetQuery) => {
  assertTrustedSender(event, "picker");
  return answerOf(() => callDataset(projectId, q));
});
async function callDataset(projectId: string, q?: DatasetQuery) {
  if (q && !q.relink) {
    const { filePath, canceled } = await dialog.showSaveDialog(win!, { defaultPath: "observations.csv" });
    if (canceled || !filePath) return null;
    return withLocalHostIpc(client => client.request("data.export", { ...q, dest: filePath }, { projectId }));
  }
  const pick = await dialog.showOpenDialog(win!, {
    properties: ["openFile"],
    filters: [{ name: "Data", extensions: ["csv", "tsv", "json"] }],
  });
  if (pick.canceled) return null;
  const file = pick.filePaths[0];
  if (q?.relink)
    return withLocalHostIpc(client => client.request("dataset.relink", { source: q.source, file }, { projectId }));
  const result = await withLocalHostIpc(client => client.request("dataset.import.begin", { file }, { projectId }));
  return { ...result, name: path.basename(file) };
}
ipcMain.handle("desktop:pick-project", async event => {
  assertTrustedSender(event, "picker");
  const res = await dialog.showOpenDialog(win!, { properties: ["openDirectory", "createDirectory"] });
  return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
});

ipcMain.handle("desktop:set-titlebar-theme", async (event, theme: "dark" | "light") => {
  assertTrustedSender(event, "theme");
  try {
    nativeTheme.themeSource = theme === "light" ? "light" : "dark";
    win!.setTitleBarOverlay?.({
      color: theme === "light" ? "#f4f4f6" : "#101013",
      symbolColor: theme === "light" ? "#111114" : "#f4f4f6",
      height: 40,
    });
  } catch {
    // The title bar overlay is not available on every platform; the theme still applies to the page.
  }
});

const approvalToasts = new ApprovalToasts({
  Native: Notification,
  platform: process.platform,
  open: target => {
    if (!win) return;
    bringToFront(win);
    win.webContents.send("desktop:approval-open", target);
  },
  decide: click => win?.webContents.send("desktop:approval-decide", click),
  unknown: () => win && bringToFront(win),
});
/** The text size of Windows' accessibility settings. Larger letters leave less room for the request. */
const textScale = () =>
  new Promise<number>(resolve => {
    if (process.platform !== "win32") return resolve(1);
    const args = ["query", "HKCU\\Software\\Microsoft\\Accessibility", "/v", "TextScaleFactor"];
    const reg = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
    execFile(reg, args, { windowsHide: true, timeout: 2000 }, (_error, out) => resolve(parseTextScale(String(out))));
  });
ipcMain.handle("desktop:approval-notice", async (event, raw: unknown) => {
  assertTrustedSender(event, "approval notice");
  const request = parseApprovalNotices(raw);
  const scale = await textScale();
  if (!win || (!approvalToasts.isLocked && win.isFocused())) return;
  approvalToasts.show(request, scale);
  // One may have been decided meanwhile.
  approvalToasts.keep(waitingApprovals);
});
let waitingApprovals: string[] = [];
ipcMain.handle("desktop:approvals-waiting", (event, raw: unknown) => {
  assertTrustedSender(event, "waiting approvals");
  waitingApprovals = parseWaiting(raw);
  approvalToasts.keep(waitingApprovals);
});
// A decision from a notification that the host refused: the window comes, with the message.
ipcMain.handle("desktop:approval-failed", event => {
  assertTrustedSender(event, "failed approval");
  bringToFront(win!);
});
function setScreenLocked(locked: boolean) {
  approvalToasts.setLocked(locked);
  win?.webContents.send("desktop:screen-locked", locked);
}
app.once("before-quit", () => approvalToasts.closeAll());
void app.whenReady().then(() => {
  if (process.platform === "win32") Notification.handleActivation(details => approvalToasts.activated(details));
  powerMonitor.on("lock-screen", () => setScreenLocked(true));
  powerMonitor.on("unlock-screen", () => setScreenLocked(false));
  if (powerMonitor.getSystemIdleState(60) === "locked") setScreenLocked(true);
});

ipcMain.handle("desktop:secret-set", async (event, envRef: unknown, value: unknown) => {
  assertTrustedSender(event, "secret-set");
  if (typeof envRef !== "string" || typeof value !== "string") {
    throw new Error("Invalid secret-set arguments");
  }
  return await withLocalHostIpc(client => client.request("keychain.setLocal", { envRef, value }));
});

ipcMain.handle("desktop:secret-delete", async (event, envRef: unknown) => {
  assertTrustedSender(event, "secret-delete");
  if (typeof envRef !== "string") {
    throw new Error("Invalid secret-delete arguments");
  }
  return await withLocalHostIpc(client => client.request("keychain.deleteLocal", { envRef }));
});

ipcMain.handle("desktop:update-security-policy", async (event, patch: unknown, expectedRevision?: unknown) => {
  assertTrustedSender(event, "update-security-policy");
  if (!patch || typeof patch !== "object") {
    throw new Error("Invalid security policy patch");
  }
  return await withLocalHostIpc(client =>
    client.request("host.config.update", {
      patch: patch as HostConfigPatch, // The host checks it.
      ...(typeof expectedRevision === "number" ? { expectedRevision } : {}),
    }),
  );
});

// Closing the window exits only the thin UI shell; apps/server stays alive in background.
app.on("window-all-closed", () => app.quit());

app
  .whenReady()
  .then(async () => {
    nativeTheme.themeSource = "dark";
    if (process.platform !== "darwin") {
      Menu.setApplicationMenu(null);
    }
    const boot = await hostConnection.current().catch(error => {
      // Who started the app with a click sees neither the console nor the exit code.
      const { title, content } = hostFailureText(error, resolveHostDir());
      dialog.showErrorBox(title, content);
      throw error;
    });
    pagePort = wsPortOf(boot.wsUrl);
    protocol.handle(APP_SCHEME, request => appProtocolResponse(webRoot, request, pagePort));
    const migration = await migrateLegacyStorage(webRoot, app.getPath("userData"));
    if (migration.error) {
      console.error("Storage migration from file:// failed, retrying next start:", migration.error);
    }

    win = new BrowserWindow({
      width: 1360,
      height: 860,
      minWidth: 820,
      minHeight: 520,
      backgroundColor: "#0a0a0c",
      autoHideMenuBar: true,
      titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
      ...(process.platform !== "darwin"
        ? { titleBarOverlay: { color: "#101013", symbolColor: "#f4f4f6", height: 40 } }
        : {}),
      // Elsewhere the window has the icon of the program.
      ...(process.platform === "linux" ? { icon: fileURLToPath(new URL("./icon.png", import.meta.url)) } : {}),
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
      win = null;
    });
    await win.loadURL(APP_ENTRY_URL);
  })
  .catch(error => {
    console.error(error);
    app.exit(1);
  });
