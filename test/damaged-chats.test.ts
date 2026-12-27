// A file with chats that the host cannot use is never overwritten, and the user and the log hear of it.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { ThreadStore } from "../apps/server/src/threads.ts";
import type { ChatsSaving } from "../packages/contracts/src/index.ts";

function setUp(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-chats-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log: string[] = [];
  t.mock.method(console, "error", (line: string) => log.push(line));
  return {
    dir,
    file: path.join(dir, "threads.json"),
    log,
    open: (heard?: (s: ChatsSaving) => void) => new ThreadStore("p", dir, heard),
  };
}

test("a damaged file is kept, and the new chat names it", t => {
  const { dir, file, log, open } = setUp(t);
  const damaged = '{"threads":[{"threadId":"thread-a","title":"Month of wo';
  fs.writeFileSync(file, damaged);
  const [{ items }] = open().list();
  const kept = fs.readdirSync(dir).find(name => name.startsWith("threads.json.invalid-"));
  assert.ok(kept);
  assert.equal(fs.readFileSync(path.join(dir, kept), "utf8"), damaged);
  assert.equal(items.length, 1);
  assert.equal(items[0].bodyKey, "center.chatsDamaged");
  assert.deepEqual(items[0].bodyParams, { file: path.join(dir, kept) });
  assert.equal(log.length, 1);
  assert.match(log[0], /CHATS_DAMAGED/);
  assert.doesNotMatch(log[0], /Month/, "no text of a chat is in the log");
  assert.deepEqual(open().list()[0].items, items, "the new chats are saved as before");
});

test("a file that cannot be read stays as it is", t => {
  const { file, log, open } = setUp(t);
  const saved = '{"threads":[{"threadId":"thread-a","title":"A","triage":"active","items":[]}]}';
  fs.writeFileSync(file, saved);
  const read = t.mock.method(fs, "readFileSync", () => {
    throw Object.assign(Error("EBUSY: resource busy"), { code: "EBUSY" });
  });
  syncBuiltinESMExports();
  const store = open();
  assert.equal(store.list()[0].items[0].bodyKey, "center.chatsUnreadable");
  store.create({ title: "New" });
  read.mock.restore();
  syncBuiltinESMExports();
  assert.equal(fs.readFileSync(file, "utf8"), saved);
  assert.equal(log.length, 1);
  assert.match(log[0], /CHATS_NOT_READ .*EBUSY/);
  assert.equal(open().list()[0].title, "A");
});

test("a save that fails is said once, in the log and to the window, and also that one works again", t => {
  const { file, log, open } = setUp(t);
  const heard: ChatsSaving[] = [];
  const store = open(saving => heard.push(saving));
  store.create();
  assert.deepEqual([heard, store.notSaved], [[], null]);
  fs.rmSync(file);
  // A folder at this place cannot be replaced by a file.
  fs.mkdirSync(path.join(file, "x"), { recursive: true });
  store.create();
  store.create();
  assert.equal(log.length, 1);
  assert.match(log[0], /CHATS_NOT_SAVED/);
  const { notSaved } = store;
  assert.ok(notSaved && log[0].includes(notSaved.replace(/\s+/g, " ")), "with the same reason");
  assert.deepEqual(heard, [{ notSaved }]);
  fs.rmSync(file, { recursive: true });
  store.create();
  store.create();
  assert.deepEqual([heard, store.notSaved], [[{ notSaved }, { notSaved: null }], null]);
  assert.equal(open().list().length, 6);
});
