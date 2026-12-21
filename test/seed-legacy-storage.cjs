// Test-only Electron entry: writes renderer storage at the old file:// origin into a profile, as a build from before
// adept://app (#49) would have left it, so a suite can check that the desktop copies it to adept://app on first start.
const { app, BrowserWindow, session } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

app.setPath("userData", process.env.ADEPT_PROFILE);
const seed = JSON.parse(process.env.ADEPT_LEGACY_SEED);

app
  .whenReady()
  .then(async () => {
    const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
    await win.loadURL(pathToFileURL(path.resolve("dist/web/storage-migration.html")).href);
    await win.webContents.executeJavaScript(`(async (seed) => {
      for (const [key, value] of Object.entries(seed.local)) localStorage.setItem(key, value);
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open("adept-outbox-v2", 1);
        req.onupgradeneeded = () => {
          const store = req.result.createObjectStore("outbox", { keyPath: ["projectId", "requestId"] });
          store.createIndex("byProject", "projectId", { unique: false });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction("outbox", "readwrite");
        for (const entry of seed.outbox) tx.objectStore("outbox").put(entry);
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      db.close();
      if (location.protocol !== "file:") throw new Error("seed page is not at file://");
    })(${JSON.stringify(seed)})`);
    // Make Chromium write Local Storage and IndexedDB to disk before the process exits.
    session.defaultSession.flushStorageData();
    win.destroy();
    await new Promise(resolve => setTimeout(resolve, 300));
    app.quit();
  })
  .catch(error => {
    console.error(error);
    app.exit(1);
  });
