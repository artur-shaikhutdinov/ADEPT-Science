import { WebContentsView } from "electron";
import * as fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { APP_ORIGIN } from "./app-protocol.ts";

/**
 * One-time copy of the renderer's storage from the old `file://` origin to `adept://app` (SEC-02, #49).
 *
 * Chromium keys localStorage and IndexedDB by origin, so moving the renderer from `file://` to `adept://app` would
 * otherwise drop the user's preferences, drafts and layout (localStorage) and, worse, review decisions still waiting in
 * the outbox (IndexedDB `adept-outbox-v2`). Before the first window loads, two hidden views open the same inert page
 * (`storage-migration.html`, no scripts) once at each origin: the first reads, the second writes. Keys already set at
 * `adept://app` and outbox entries already there are kept, so the copy is idempotent and never overwrites newer data.
 * The `file://` data is left in place, so an older build still finds it. A marker file in userData records success;
 * on failure the window still opens and the copy is retried at the next start.
 */
export const STORAGE_MIGRATION_PAGE = "storage-migration.html";
export const STORAGE_MIGRATION_MARKER = "storage-origin-migration.json";
/** Must match apps/web/src/store/outbox.ts (checked by test/desktop-app-protocol.test.ts). */
export const OUTBOX_DB = { name: "adept-outbox-v2", version: 1, store: "outbox", keyPath: ["projectId", "requestId"] };

type Snapshot = { local: Record<string, string>; outbox: unknown[] };
export type StorageMigrationResult = { from: string; to: string; at: string; keys: number; records: number };

function readScript(): string {
  return `(async () => {
    const local = {};
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key !== null) local[key] = localStorage.getItem(key);
    }
    let outbox = [];
    const names = (await indexedDB.databases()).map(d => d.name);
    if (names.includes(${JSON.stringify(OUTBOX_DB.name)})) {
      outbox = await new Promise((resolve, reject) => {
        const req = indexedDB.open(${JSON.stringify(OUTBOX_DB.name)});
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(${JSON.stringify(OUTBOX_DB.store)})) {
            db.close();
            resolve([]);
            return;
          }
          const all = db.transaction(${JSON.stringify(OUTBOX_DB.store)}, "readonly").objectStore(${JSON.stringify(OUTBOX_DB.store)}).getAll();
          all.onsuccess = () => { db.close(); resolve(all.result); };
          all.onerror = () => { db.close(); reject(all.error); };
        };
      });
    }
    return { local, outbox };
  })()`;
}

function writeScript(snapshot: Snapshot): string {
  return `(async (data) => {
    let keys = 0;
    for (const [key, value] of Object.entries(data.local)) {
      if (localStorage.getItem(key) === null) {
        localStorage.setItem(key, value);
        keys++;
      }
    }
    let records = 0;
    if (data.outbox.length) {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(${JSON.stringify(OUTBOX_DB.name)}, ${OUTBOX_DB.version});
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(${JSON.stringify(OUTBOX_DB.store)})) {
            const store = db.createObjectStore(${JSON.stringify(OUTBOX_DB.store)}, { keyPath: ${JSON.stringify(OUTBOX_DB.keyPath)} });
            store.createIndex("byProject", "projectId", { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction(${JSON.stringify(OUTBOX_DB.store)}, "readwrite");
        const store = tx.objectStore(${JSON.stringify(OUTBOX_DB.store)});
        for (const entry of data.outbox) {
          const add = store.add(entry);
          add.onsuccess = () => records++;
          // Only a duplicate is skipped: the entry is already queued at adept://app, keep that one. Any other error
          // (for example QuotaExceededError) aborts the transaction, so no marker is written and the copy is retried.
          add.onerror = event => {
            if (add.error?.name !== "ConstraintError") return;
            event.preventDefault();
            event.stopPropagation();
          };
        }
        tx.oncomplete = () => resolve(undefined);
        tx.onabort = () => reject(tx.error);
      });
      db.close();
    }
    return { keys, records };
  })(${JSON.stringify(snapshot)})`;
}

async function inHiddenView<T>(url: string, script: string): Promise<T> {
  // A WebContentsView that is never attached to a window: no BrowserWindow, no preload, no IPC bridge.
  const view = new WebContentsView({
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true },
  });
  try {
    view.webContents.on("will-navigate", event => event.preventDefault());
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    await view.webContents.loadURL(url);
    return (await view.webContents.executeJavaScript(script)) as T;
  } finally {
    view.webContents.close();
  }
}

/**
 * Copies `file://` storage to `adept://app` once per profile. Never throws: a failure is returned as an error string
 * and the copy is retried next start.
 */
export async function migrateLegacyStorage(
  webRoot: string,
  userData: string,
): Promise<{ result?: StorageMigrationResult; skipped?: true; error?: string }> {
  const marker = path.join(userData, STORAGE_MIGRATION_MARKER);
  if (fs.existsSync(marker)) return { skipped: true };
  try {
    const page = path.join(webRoot, STORAGE_MIGRATION_PAGE);
    const snapshot = await inHiddenView<Snapshot>(pathToFileURL(page).href, readScript());
    const counts = await inHiddenView<{ keys: number; records: number }>(
      `${APP_ORIGIN}/${STORAGE_MIGRATION_PAGE}`,
      writeScript(snapshot),
    );
    const result: StorageMigrationResult = { from: "file://", to: APP_ORIGIN, at: new Date().toISOString(), ...counts };
    fs.writeFileSync(marker, JSON.stringify(result, null, 2) + "\n");
    return { result };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
