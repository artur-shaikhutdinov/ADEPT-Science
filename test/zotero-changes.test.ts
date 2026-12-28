import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ZoteroChanges, syncScope } from "../apps/server/src/zoteroChanges.ts";
import { Zotero } from "../apps/server/src/zotero.ts";
import { InMemoryKeychainBackend } from "../packages/harness/src/keychain.ts";
import { Project } from "../packages/storage/src/index.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("Zotero queue persists unconfirmed versions, isolates instances and reports missing linked sources", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-delta-"));
  const project = new Project(path.join(root, "science"));
  const database = path.join(root, "host.sqlite");
  const connection = { channel: "desktop", library: "users/0" };
  let server = "desktop-a",
    latest = 7;
  const versions: Record<string, number> = { AAAAAAAA: 6, BBBBBBBB: 7 };
  const seen: string[] = [];
  const create = () =>
    new Zotero(
      new InMemoryKeychainBackend(),
      async input => {
        const url = new URL(String(input));
        const headers = {
          "Zotero-API-Version": "3",
          "Zotero-Server-ID": server,
          "Last-Modified-Version": String(latest),
        };
        if (url.pathname === "/api/") return new Response("", { headers });
        const item = (key: string) => ({ key, version: versions[key], data: { itemType: "book", title: key } });
        if (url.searchParams.has("format")) {
          const since = url.searchParams.get("since");
          seen.push(since ?? "full");
          return Response.json(Object.fromEntries(Object.entries(versions).filter(([, v]) => v > Number(since))), {
            headers,
          });
        }
        const keys = url.searchParams.get("itemKey");
        return Response.json(keys ? keys.split(",").map(item) : item(url.pathname.split("/").at(-1)!));
      },
      database,
    );
  let service = create();
  t.after(() => {
    service.close();
    project.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const scan = (rescan = false) => service.rpc(project, "zotero.changes", { connection, rescan });
  const plan = () =>
    service.rpc(project, "zotero.sync.preview", {
      connection,
      direction: "import",
      key: "AAAAAAAA",
      citationId: "book",
    });
  const apply = (planId: string) => service.rpc(project, "zotero.sync.apply", { planId }, crypto.randomUUID());
  assert.equal((await scan()).count, 2);
  await service.rpc(project, "zotero.sync.cancel", { planId: (await plan()).planId }, crypto.randomUUID());
  assert.equal((await scan()).count, 2);
  await apply((await plan()).planId);
  service.close();
  service = create();
  const next = await scan();
  assert.deepEqual(
    next.items.map((i: any) => i.key),
    ["BBBBBBBB"],
  );
  assert.deepEqual(seen, ["full", "7", "7"]);
  versions.AAAAAAAA = ++latest;
  const change = await scan();
  assert.equal(change.items[0].citationId, "book");
  const stale = await plan();
  versions.AAAAAAAA = ++latest;
  await assert.rejects(apply(stale.planId), /conflict/);
  assert.equal((await scan()).count, 2);
  await apply((await plan()).planId);
  assert.equal((await scan()).count, 1);
  server = "desktop-b";
  assert.equal((await scan()).count, 2);
  assert.equal(seen.at(-1), "full");
  server = "desktop-a";
  delete versions.AAAAAAAA;
  latest++;
  assert.deepEqual((await scan(true)).unavailable, ["book"]);
  assert.equal(project.events.length, 1);
  project.verify();
});

test("Zotero version batches page deterministically and never lose queued changes on incomplete or interrupted responses", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sync = new ZoteroChanges(db);
  const scope = syncScope("p", { channel: "web", library: "users/1" }, "web");
  assert.notEqual(scope, syncScope("p", { channel: "web", library: "groups/1" }, "web"));
  assert.notEqual(scope, syncScope("p2", { channel: "web", library: "users/1" }, "web"));
  const versions = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [String(i).padStart(8, "0"), 1]));
  let mode = "partial";
  const request = async (route: string) => {
    const q = new URL("https://example.org" + route).searchParams;
    if (q.has("format")) {
      assert.equal(q.get("since"), mode === "partial" || mode === "interrupt" ? null : "1");
      return Response.json(q.has("since") ? {} : versions, {
        headers: { "Last-Modified-Version": "1", ...(mode === "partial" ? { "Total-Results": "52" } : {}) },
      });
    }
    if (mode === "interrupt") throw Error("offline");
    const keys = q.get("itemKey")!.split(",");
    assert.ok(keys.length <= 50);
    return Response.json(keys.reverse().map(key => ({ key, version: 1, data: { title: key } })));
  };
  const scan = (start = 0) => sync.scan(scope, { start }, request, () => undefined);
  await assert.rejects(scan(), /Incomplete/);
  mode = "interrupt";
  await assert.rejects(scan(), /offline/);
  mode = "resume";
  const first = await scan();
  assert.equal(first.count, 51);
  assert.equal(first.items[0].key, "00000000");
  assert.equal((await scan(50)).items[0].key, "00000050");
  sync.acknowledge(scope, "00000000", 1);
  assert.equal((await scan(50)).offset, 0);
});
