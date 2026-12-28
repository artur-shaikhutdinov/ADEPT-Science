import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Zotero } from "../apps/server/src/zotero.ts";
import { attachmentRpc } from "../apps/server/src/libraryFiles.ts";
import { paperRpc } from "../apps/server/src/paper.ts";
import { moveSnapshot } from "../apps/server/src/data.ts";
import { InMemoryKeychainBackend } from "../packages/harness/src/keychain.ts";
import { Project } from "../packages/storage/src/index.ts";

test("Zotero selected notes and highlights survive transfer without reading approval or outbound highlights", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-material-"));
  const p = new Project(path.join(dir, "project"));
  const writes: any[] = [];
  const note = {
    key: "NOTETEST",
    version: 3,
    data: { parentItem: "ITEMTEST", itemType: "note", note: "<b>Source</b>" },
  };
  const highlight = {
    key: "MARKTEST",
    version: 5,
    data: {
      parentItem: "PDFTEST1",
      itemType: "annotation",
      annotationType: "highlight",
      annotationText: "Excerpt",
      annotationComment: "Check",
      annotationPageLabel: "12",
    },
  };
  const z = new Zotero(new InMemoryKeychainBackend(), async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/"))
      return new Response("", { headers: { "Zotero-Server-ID": "instance", "Zotero-API-Version": "3" } });
    if (url.endsWith("/authorize")) return Response.json({ key: "x".repeat(32), remember: false });
    if (init?.method === "PATCH" || init?.method === "POST") {
      writes.push(JSON.parse(String(init.body)));
      if (init.method === "PATCH") {
        assert.equal(new Headers(init.headers).get("If-Unmodified-Since-Version"), "3");
        return new Response(null, { status: 204, headers: { "Last-Modified-Version": "4" } });
      }
      return Response.json({ successful: { 0: { key: writes.at(-1)[0].key, version: 1 } } });
    }
    if (url.includes("/children?")) return Response.json([note, highlight]);
    return Response.json(url.endsWith(note.key) ? note : highlight);
  });
  t.after(() => {
    z.close();
    p.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  const citationId = "test";
  paperRpc(
    p,
    "citation.create",
    { citationId, source: { title: "Fixture", citeKey: "source" }, expectedRevision: 0 },
    "cite",
  );
  const connection = { channel: "desktop", library: "users/0" };
  const rpc = (m: string, args: object) => z.rpc(p, "zotero." + m, args, crypto.randomUUID());
  const apply = (plan: any) => rpc("sync.apply", { planId: plan.planId });
  const list = await rpc("material.list", { connection, parent: "ITEMTEST", kind: "note" });
  assert.deepEqual(
    list.items.map((i: any) => i.key),
    ["NOTETEST"],
  );
  const base = { connection, citationId, direction: "import", server: list.server };
  const selected = { ...base, kind: "note", parent: "ITEMTEST", key: note.key, expectedVersion: 3 };
  const marked = { ...base, kind: "annotation", parent: "PDFTEST1", key: highlight.key, expectedVersion: 5 };
  const preview = (input: object) => rpc("sync.preview", input);
  await assert.rejects(preview({ ...selected, expectedVersion: 1 }), /changed/);
  await assert.rejects(preview({ ...selected, parent: "OTHER123" }), /parent/);
  const stale = await preview(marked);
  highlight.version++;
  await assert.rejects(apply(stale), /conflict/);
  highlight.version--;
  await apply(await preview(marked));
  await apply(await preview(selected));
  await apply(await preview(selected));
  await assert.rejects(preview({ ...marked, direction: "send", text: "No" }), /Only selected/);
  const outgoing = { ...selected, direction: "send", text: "A < B & C" };
  const update = await preview(outgoing);
  assert.equal(update.before.note, note.data.note);
  assert.equal(writes.length, 0);
  await apply(update);
  await apply(await preview({ ...outgoing, key: undefined }));
  const key = writes[1][0].key;
  assert.match(key, /^[A-Z0-9]{8}$/);
  assert.deepEqual(writes, [
    { note: "<p>A &lt; B &amp; C</p>" },
    [{ key, version: 0, note: "<p>A &lt; B &amp; C</p>", itemType: "note", parentItem: "ITEMTEST" }],
  ]);
  assert.deepEqual(paperRpc(p, "citation.get", { citationId }).read, []);
  assert.deepEqual(await attachmentRpc(p, "library.attachment.list", { citationId }), []);
  const snapshot = path.join(dir, "copy");
  await moveSnapshot(p.dir, snapshot, p);
  await moveSnapshot(snapshot, snapshot + "-restored");
  const restored = new Project(snapshot + "-restored");
  try {
    restored.verify();
    const { items: materials } = await attachmentRpc(restored, "library.attachment.materials", { citationId });
    assert.equal(materials.length, 2);
    assert.equal(materials[0].change.page, "12");
    assert.equal(materials[1].change.note, note.data.note);
  } finally {
    restored.close();
  }
});
