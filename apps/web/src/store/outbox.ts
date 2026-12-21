import type { ClientOutboxEntry } from "../../../../packages/contracts/src/index.ts";

// The desktop shell copies this database across the file:// -> adept://app origin change (#49, storage-migration.ts).
export const OUTBOX_DB_NAME = "adept-outbox-v2";
export const OUTBOX_STORE_NAME = "outbox";
export const OUTBOX_DB_VERSION = 1;
const DB_NAME = OUTBOX_DB_NAME;
const STORE_NAME = OUTBOX_STORE_NAME;

/**
 * Where review decisions wait until the host confirms them. Normally IndexedDB, so they survive a reload or a crash.
 * If IndexedDB cannot be opened (for example Chromium's "Internal error opening backing store" when the profile path
 * cannot be represented in the system locale, FUN-01 / #57), the outbox falls back to memory for the rest of the
 * session instead of failing every project switch. Entries kept in memory are lost when the window closes, so the UI
 * shows a warning while `getOutboxStorage().mode === "memory"`.
 */
export type OutboxStorage = { mode: "indexeddb" } | { mode: "memory"; reason: string };

let storage: OutboxStorage = { mode: "indexeddb" };
const listeners = new Set<(storage: OutboxStorage) => void>();
const memory = new Map<string, ClientOutboxEntry>();
const memoryKey = (projectId: string, requestId: string) => `${projectId}\u0000${requestId}`;

let dbPromise: Promise<IDBDatabase> | undefined;

export function getOutboxStorage(): OutboxStorage {
  return storage;
}

/** Calls `listener` whenever the outbox changes storage. Returns a function that removes the listener. */
export function subscribeOutboxStorage(listener: (storage: OutboxStorage) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function useMemory(err: unknown) {
  if (storage.mode === "memory") return;
  const reason = err instanceof Error || err instanceof DOMException ? err.message : String(err);
  storage = { mode: "memory", reason: reason || "IndexedDB unavailable" };
  console.warn(`[outbox] IndexedDB unavailable, keeping pending decisions in memory: ${storage.reason}`);
  for (const listener of listeners) listener(storage);
}

function openDb(): Promise<IDBDatabase> {
  return (dbPromise ??= new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is not available"));
      return;
    }
    const req = indexedDB.open(DB_NAME, OUTBOX_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: ["projectId", "requestId"] });
        store.createIndex("byProject", "projectId", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Unable to open outbox database"));
  }));
}

/** The database, or `null` once the outbox has fallen back to memory. */
async function database(): Promise<IDBDatabase | null> {
  if (storage.mode === "memory") return null;
  try {
    return await openDb();
  } catch (err) {
    useMemory(err);
    return null;
  }
}

export async function listOutboxEntries(projectId?: string): Promise<ClientOutboxEntry[]> {
  const db = await database();
  if (!db) return [...memory.values()].filter(e => projectId === undefined || e.projectId === projectId);
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const req = projectId ? store.index("byProject").getAll(projectId) : store.getAll();
    req.onsuccess = () => resolve((req.result as ClientOutboxEntry[]) ?? []);
    req.onerror = () => reject(req.error ?? new Error("Unable to read outbox"));
  });
}

export async function saveOutboxEntry(entry: ClientOutboxEntry): Promise<void> {
  const db = await database();
  if (!db) {
    memory.set(memoryKey(entry.projectId, entry.requestId), entry);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite", { durability: "strict" });
    tx.objectStore(STORE_NAME).put(entry);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Unable to persist outbox entry"));
    tx.onerror = () => reject(tx.error ?? new Error("Unable to persist outbox entry"));
  });
}

export async function clearOutboxEntry(projectId: string, requestId: string): Promise<void> {
  const db = await database();
  if (!db) {
    memory.delete(memoryKey(projectId, requestId));
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite", { durability: "strict" });
    tx.objectStore(STORE_NAME).delete([projectId, requestId]);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Unable to clear outbox entry"));
    tx.onerror = () => reject(tx.error ?? new Error("Unable to clear outbox entry"));
  });
}
