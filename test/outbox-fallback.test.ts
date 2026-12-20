import { test } from "node:test";
import assert from "node:assert/strict";
import type { ClientOutboxEntry } from "../packages/contracts/src/index.ts";

// FUN-01 (#57): when IndexedDB cannot be opened, the review outbox keeps working in memory and reports it, instead of
// failing every project switch with "Internal error opening backing store for indexedDB.open".

type OutboxModule = typeof import("../apps/web/src/store/outbox.ts");
let instance = 0;
/** A fresh copy of the module, so each test starts with its own storage state. */
const freshOutbox = (): Promise<OutboxModule> => import(`../apps/web/src/store/outbox.ts?case=${++instance}`);

const entry = (projectId: string, requestId: string): ClientOutboxEntry =>
  ({
    projectId,
    requestId,
    bindingId: "oscillator.period",
    candidate: "R2",
    decision: "Accepted",
  }) as ClientOutboxEntry;

function withIndexedDb(value: unknown, t: { after: (fn: () => void) => void }) {
  const had = "indexedDB" in globalThis;
  const saved = (globalThis as Record<string, unknown>).indexedDB;
  (globalThis as Record<string, unknown>).indexedDB = value;
  t.after(() => {
    if (had) (globalThis as Record<string, unknown>).indexedDB = saved;
    else delete (globalThis as Record<string, unknown>).indexedDB;
  });
}

/** An IndexedDB whose open() fails the way Chromium does when it cannot open the backing store. */
function failingIndexedDb() {
  const calls = { open: 0 };
  const factory = {
    open() {
      calls.open++;
      const req: Record<string, unknown> = {};
      setTimeout(() => {
        req.error = new DOMException("Internal error opening backing store for indexedDB.open.", "UnknownError");
        (req.onerror as () => void)?.();
      }, 0);
      return req;
    },
  };
  return { factory, calls };
}

test("an IndexedDB that cannot be opened falls back to memory and says why (FUN-01)", async t => {
  const { factory, calls } = failingIndexedDb();
  withIndexedDb(factory, t);
  const outbox = await freshOutbox();
  const seen: unknown[] = [];
  outbox.subscribeOutboxStorage(s => seen.push(s));
  assert.deepEqual(outbox.getOutboxStorage(), { mode: "indexeddb" });

  await outbox.saveOutboxEntry(entry("p1", "r1"));
  const memory = { mode: "memory", reason: "Internal error opening backing store for indexedDB.open." };
  assert.deepEqual(outbox.getOutboxStorage(), memory);
  assert.deepEqual(seen, [memory], "listeners are told once");

  await outbox.saveOutboxEntry(entry("p1", "r2"));
  await outbox.saveOutboxEntry(entry("p2", "r3"));
  assert.deepEqual((await outbox.listOutboxEntries("p1")).map(e => e.requestId).sort(), ["r1", "r2"]);
  assert.deepEqual((await outbox.listOutboxEntries()).length, 3);

  await outbox.clearOutboxEntry("p1", "r1");
  assert.deepEqual(
    (await outbox.listOutboxEntries("p1")).map(e => e.requestId),
    ["r2"],
  );
  assert.equal(calls.open, 1, "IndexedDB is not retried on every call after the fallback");
  assert.equal(seen.length, 1);
});

test("without IndexedDB at all the outbox also works in memory (FUN-01)", async t => {
  withIndexedDb(undefined, t);
  const outbox = await freshOutbox();
  assert.deepEqual(await outbox.listOutboxEntries("p1"), []);
  assert.deepEqual(outbox.getOutboxStorage(), { mode: "memory", reason: "IndexedDB is not available" });
  await outbox.saveOutboxEntry(entry("p1", "r1"));
  await outbox.saveOutboxEntry(entry("p1", "r1"));
  assert.equal((await outbox.listOutboxEntries("p1")).length, 1, "saving the same request twice keeps one entry");
});
