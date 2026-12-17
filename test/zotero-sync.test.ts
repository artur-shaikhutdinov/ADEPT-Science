import { test } from "node:test";
import assert from "node:assert/strict";
import { Zotero } from "../apps/server/src/zotero.ts";
import { InMemoryKeychainBackend } from "../packages/harness/src/keychain.ts";
import { Project } from "../packages/storage/src/index.ts";
import { paperRpc } from "../apps/server/src/paper.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("Separate Desktop/Web authorizations, explicit preview and version conflict", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-zotero-"));
  const project = new Project(dir);
  t.after(() => {
    project.close();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  let version = 7,
    server = "test",
    writes = 0;
  const keys = new InMemoryKeychainBackend();
  const zotero = new Zotero(keys, async (input, init) => {
    const url = String(input);
    const headers = new Headers(init!.headers);
    if (url.endsWith("/api/"))
      return new Response("", {
        headers: { "Zotero-API-Version": "3", "Zotero-Server-ID": server },
      });
    if (url.includes("localhost")) {
      assert.equal(headers.get("Zotero-Server-ID"), server);
      if (url.endsWith("/authorize"))
        return Response.json({ key: "a".repeat(32), remember: false });
      if (init!.method === "PATCH")
        assert.equal(headers.get("Zotero-API-Key"), "a".repeat(32));
    } else {
      assert.equal(headers.get("Zotero-API-Key"), "b".repeat(32));
      if (url.endsWith("/current"))
        return Response.json({ userID: 1, access: {} });
    }
    if (init!.method === "PATCH") {
      if (version !== Number(headers.get("If-Unmodified-Since-Version")))
        return new Response(null, { status: 412 });
      writes++;
      return new Response(null, { status: 204 });
    }
    return Response.json({
      version,
      data: { itemType: "book", title: "Source" },
    });
  });
  await zotero.connect("b".repeat(32));
  const input = {
    connection: { channel: "desktop", library: "users/0" },
    citationId: "source",
    key: "ABCDEFGH",
    direction: "import",
  };
  const plan = () => zotero.rpc(project, "zotero.sync.preview", input);
  const apply = ({ planId }: any) =>
    zotero.rpc(project, "zotero.sync.apply", { planId }, crypto.randomUUID());
  const incoming = await plan();
  assert.equal(project.events.length, 0);
  await apply(incoming);
  paperRpc(
    project,
    "citation.update",
    {
      citationId: "source",
      expectedRevision: 1,
      source: { citeKey: "source", title: "Updated" },
    },
    "edit",
  );
  input.direction = "send";
  const stale = await plan();
  version++;
  await assert.rejects(apply(stale), /412/);
  const instance = await plan();
  server = "another";
  await assert.rejects(apply(instance), /instance/);
  const pending = await plan();
  assert.equal(writes, 0);
  await apply(pending);
  await assert.rejects(apply(pending), /Expired/);
  input.connection = { channel: "web", library: "users/1" };
  await apply(await plan());
  assert.equal(writes, 2);
});
