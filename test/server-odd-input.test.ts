// Pins how the server reads input it does not control, where R1 (#61) replaced `any` with checks: a threads.json
// written by an older or edited copy, a host config patch from a client, and Zotero note and highlight data. The
// expectations are the behaviour before that change; the test passes on the old code too.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ThreadStore } from "../apps/server/src/threads.ts";
import { HostConfigStore } from "../apps/server/src/config.ts";
import { materialChange } from "../apps/server/src/zoteroMaterials.ts";
import { materialInput } from "../packages/contracts/src/zoteroInput.ts";
import type { HostConfigPatch } from "../packages/contracts/src/index.ts";

function tmp(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-odd-input-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("threads.json keeps only entries with a string threadId and title", t => {
  const dir = tmp(t);
  const good = { threadId: "thread-good", projectId: "p", title: "Kept", triage: "active", items: [] };
  fs.writeFileSync(
    path.join(dir, "threads.json"),
    JSON.stringify({
      threads: [null, 5, "x", [], [1, 2], {}, { threadId: 1, title: "t" }, { threadId: "a", title: 2 }, good],
    }),
  );
  assert.deepEqual(
    new ThreadStore("p", dir).list().map(th => th.threadId),
    ["thread-good"],
  );
});

test("threads.json that is not an object of threads starts a fresh session", t => {
  for (const body of ["null", "[]", '"text"', "5", '{"threads":{"0":{"threadId":"a","title":"t"}}}', "{bad json"]) {
    const dir = tmp(t);
    fs.writeFileSync(path.join(dir, "threads.json"), body);
    const threads = new ThreadStore("p", dir).list();
    assert.equal(threads.length, 1, body);
    assert.equal(threads[0].title, "Research Session", body);
  }
});

test("a config patch cannot make full the default, whatever its shape", t => {
  const store = new HostConfigStore(tmp(t));
  // A client can send any JSON; the store gets it as the patch type unchecked.
  const send = (patch: unknown) => store.update(patch as HostConfigPatch);
  assert.throws(() => send({ defaultPermissionMode: "full" }), /cannot be set as defaultPermissionMode/);
  assert.throws(
    () => send({ defaultPermissionMode: "full", maxPermissionCeiling: "full" }),
    /cannot be set as defaultPermissionMode/,
  );
  assert.equal(store.get().defaultPermissionMode, "supervised");
  // Not an object of fields: nothing to apply, the revision still moves and supervised stays.
  for (const patch of [[], "full", 5]) {
    const { config } = send(patch);
    assert.equal(config.defaultPermissionMode, "supervised", JSON.stringify(patch));
  }
  assert.throws(() => send({ defaultPermissionMode: 5 }), /Invalid host configuration patch/);
});

test("Zotero material data that is missing, of another type or not an object is refused", () => {
  const base = { parent: "ITEMTEST", direction: "import", citationId: "c1", server: "s" };
  const note = materialInput.parse({ ...base, kind: "note", key: "NOTETEST" });
  const mark = materialInput.parse({ ...base, kind: "annotation", key: "MARKTEST" });
  const remoteNote = { itemType: "note", parentItem: "ITEMTEST", note: "<p>x</p>" };
  assert.deepEqual(materialChange(note, remoteNote), { note: "<p>x</p>" });
  for (const remote of [null, undefined, 0, "", "note", [], [remoteNote], { ...remoteNote, deleted: true }])
    assert.throws(() => materialChange(note, remote), /parent or material changed/, JSON.stringify(remote));
  assert.throws(() => materialChange(note, { ...remoteNote, note: 5 }), /expected string/i);
  assert.throws(() => materialChange(note, { itemType: "note", parentItem: "ITEMTEST" }), /expected string/i);
  const remoteMark = { itemType: "annotation", parentItem: "ITEMTEST", annotationType: "highlight" };
  assert.throws(() => materialChange(mark, remoteMark), /expected string/i);
  assert.throws(() => materialChange(mark, { ...remoteMark, annotationType: "ink" }), /Expected a highlight/);
  assert.deepEqual(materialChange(mark, { ...remoteMark, annotationText: "t", annotationComment: null }), {
    text: "t",
    comment: "",
    page: "",
    position: "",
  });
  assert.throws(() => materialChange(mark, { ...remoteMark, annotationText: "t", annotationPageLabel: 7 }));
});
