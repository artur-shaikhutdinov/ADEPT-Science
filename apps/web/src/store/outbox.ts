import type { ClientOutboxEntry } from "../../../../packages/contracts/src/index.ts";

const DB_NAME = "adept-outbox-v2";
const STORE_NAME = "outbox";

let dbPromise: Promise<IDBDatabase> | undefined;

function openDb(): Promise<IDBDatabase> {
  return (dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: ["projectId", "requestId"] });
        store.createIndex("byProject", "projectId", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = undefined;
      reject(req.error ?? new Error("Unable to open outbox database"));
    };
  }));
}

export async function listOutboxEntries(projectId?: string): Promise<ClientOutboxEntry[]> {
  const db = await openDb();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const req = projectId ? store.index("byProject").getAll(projectId) : store.getAll();
    req.onsuccess = () => resolve((req.result as ClientOutboxEntry[]) ?? []);
    req.onerror = () => reject(req.error ?? new Error("Unable to read outbox"));
  });
}

export async function saveOutboxEntry(entry: ClientOutboxEntry): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite", { durability: "strict" });
    tx.objectStore(STORE_NAME).put(entry);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Unable to persist outbox entry"));
    tx.onerror = () => reject(tx.error ?? new Error("Unable to persist outbox entry"));
  });
}

export async function clearOutboxEntry(projectId: string, requestId: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite", { durability: "strict" });
    tx.objectStore(STORE_NAME).delete([projectId, requestId]);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Unable to clear outbox entry"));
    tx.onerror = () => reject(tx.error ?? new Error("Unable to clear outbox entry"));
  });
}
