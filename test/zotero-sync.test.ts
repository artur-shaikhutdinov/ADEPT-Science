import { test } from "node:test";
import assert from "node:assert/strict";
import { Zotero } from "../apps/server/src/zotero.ts";
import { InMemoryKeychainBackend } from "../packages/harness/src/keychain.ts";
import { Project } from "../packages/storage/src/index.ts";
import { paperRpc } from "../apps/server/src/paper.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("Separate Desktop/Web authorizations, explicit preview and version conflict [US-022]", async t => {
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
  const receipts = path.join(dir, "host-receipts.sqlite");
  const zotero = new Zotero(
    keys,
    async (input, init) => {
      const url = String(input);
      const headers = new Headers(init!.headers);
      if (url.endsWith("/api/"))
        return new Response("", {
          headers: { "Zotero-API-Version": "3", "Zotero-Server-ID": server },
        });
      if (url.includes("localhost")) {
        assert.equal(headers.get("Zotero-Server-ID"), server);
        if (url.endsWith("/authorize")) return Response.json({ key: "a".repeat(32), remember: false });
        if (init!.method === "PATCH") assert.equal(headers.get("Zotero-API-Key"), "a".repeat(32));
      } else {
        assert.equal(headers.get("Zotero-API-Key"), "b".repeat(32));
        if (url.endsWith("/current")) return Response.json({ userID: 1, access: {} });
      }
      if (init!.method === "PATCH") {
        if (version !== Number(headers.get("If-Unmodified-Since-Version"))) return new Response(null, { status: 412 });
        writes++;
        return new Response(null, { status: 204 });
      }
      return Response.json({
        version,
        data: { itemType: "book", title: "Source" },
      });
    },
    receipts,
  );
  await zotero.connect("b".repeat(32));
  const input = {
    connection: { channel: "desktop", library: "users/0" },
    citationId: "source",
    key: "ABCDEFGH",
    direction: "import",
  };
  const plan = () => zotero.rpc(project, "zotero.sync.preview", input);
  const apply = ({ planId }: any) => zotero.rpc(project, "zotero.sync.apply", { planId }, crypto.randomUUID());
  const incoming = await plan();
  assert.equal(project.events.length, 0);
  const imported = await zotero.rpc(project, "zotero.sync.apply", { planId: incoming.planId }, "import-request");
  paperRpc(
    project,
    "citation.confirmReading",
    {
      citationId: "source",
      expectedRevision: 1,
      locator: "p. 3",
    },
    "read",
  );
  const unchanged = await plan();
  const again = await zotero.rpc(project, "zotero.sync.apply", { planId: unchanged.planId }, "repeat-import");
  assert.equal(again.revision, 2);
  assert.deepEqual(again.read, ["p. 3"]);
  assert.equal(project.events.length, 2);
  paperRpc(
    project,
    "citation.update",
    {
      citationId: "source",
      expectedRevision: 2,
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
  const web = { ...input, connection: { channel: "web", library: "users/1" } };
  const secondChannel = await zotero.rpc(project, "zotero.sync.preview", web);
  assert.equal(writes, 0);
  const replay = (service: Zotero, planId: string, id = "zotero-" + planId) =>
    service.rpc(project, "zotero.sync.apply", { planId }, id);
  const [sent, duplicate] = await Promise.all([
    replay(zotero, pending.planId),
    replay(zotero, pending.planId),
    assert.rejects(apply(secondChannel), /send in progress/),
  ]);
  assert.deepEqual(duplicate, sent);
  assert.equal(writes, 1);
  await assert.rejects(replay(zotero, incoming.planId, "zotero-" + pending.planId), /reused/);
  await assert.rejects(apply(pending), /Expired/);
  input.connection = { channel: "web", library: "users/1" };
  await assert.rejects(apply(secondChannel), /already sent/);
  await assert.rejects(plan(), /already sent/);
  assert.equal(writes, 1);
  // A group library is a distinct destination.
  input.connection = { channel: "web", library: "groups/1" };
  await apply(await plan());
  assert.equal(writes, 2);
  zotero.close();
  const offline = new Zotero(
    keys,
    async () => {
      throw Error("Unexpected network request");
    },
    receipts,
  );
  try {
    await assert.rejects(offline.rpc(project, "zotero.sync.preview", { ...web, key: undefined }), /already sent/);
    assert.deepEqual(await replay(offline, pending.planId), sent);
    assert.deepEqual(await replay(offline, unchanged.planId, "repeat-import"), again);
    assert.deepEqual(await offline.rpc(project, "zotero.sync.receipt", { planId: pending.planId }), sent);
    assert.equal(await offline.rpc(project, "zotero.sync.receipt", { planId: crypto.randomUUID() }), null);
    assert.deepEqual(await replay(offline, incoming.planId, "import-request"), JSON.parse(JSON.stringify(imported)));
    assert.equal(paperRpc(project, "citation.get", { citationId: "source" }).title, "Updated");
    assert.equal(fs.readFileSync(receipts).includes(Buffer.from("b".repeat(32))), false);
  } finally {
    offline.close();
  }
});
test("Collection changes require a preview, explicit approval and the correct remote version", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-zotero-collections-"));
  const project = new Project(dir);
  t.after(() => {
    project.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const connection = { channel: "web", library: "users/1" };
  let writes = 0;
  const zotero = new Zotero(new InMemoryKeychainBackend(), async (url, init) => {
    if (String(url).endsWith("keys/current")) return Response.json({ userID: 1, access: {} });
    if (init?.method === "GET")
      return Response.json({
        key: String(url).split("/").pop(),
        version: 6,
        data: { name: "Old" },
      });
    writes++;
    if (init?.method === "PATCH") {
      assert.equal(new Headers(init.headers).get("If-Unmodified-Since-Version"), "6");
      assert.deepEqual(JSON.parse(String(init.body)), { name: "New" });
      return new Response(null, { status: 204 });
    }
    assert.ok(String(url).endsWith("/users/1/collections"));
    const [{ key, version, ...fields }] = JSON.parse(String(init?.body));
    assert.match(key, /^[A-Z0-9]{8}$/);
    assert.equal(version, 0);
    assert.deepEqual(fields, { name: "New" });
    return Response.json({
      successful: { 0: { key, version: 6 } },
    });
  });
  await zotero.connect("a".repeat(32));
  const plan = (key?: string) =>
    zotero.rpc(project, "zotero.sync.preview", {
      connection,
      key,
      kind: "collection",
      direction: "send",
      name: "New",
    });
  const apply = (planId: string) => zotero.rpc(project, "zotero.sync.apply", { planId }, crypto.randomUUID());
  const cancelled = await plan();
  await zotero.rpc(project, "zotero.sync.cancel", { planId: cancelled.planId }, "cancel-plan");
  await assert.rejects(apply(cancelled.planId), /Expired/);
  const first = await plan();
  assert.equal(writes, 0);
  const collection = await apply(first.planId);
  assert.match(collection.key, /^[A-Z0-9]{8}$/);
  const rename = await plan(collection.key);
  assert.deepEqual(rename.before, { name: "Old" });
  await apply(rename.planId);
  assert.equal(writes, 2);
});
test("Zotero PDF import rechecks item version and never forwards library credentials to file storage", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-zot-pdf-"));
  const project = new Project(root);
  t.after(() => {
    project.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const parent = "ABCDEFGH",
    key = "JKLMNPQR";
  const connection = { channel: "web", library: "users/1" };
  const citationId = "ref";
  paperRpc(
    project,
    "citation.create",
    {
      citationId,
      expectedRevision: 0,
      source: { title: "Test", citeKey: "sample" },
    },
    "create",
  );
  let version = 7;
  let mutate = true;
  const file = "https://bucket.s3.amazonaws.com/doc.pdf";
  const service = new Zotero(new InMemoryKeychainBackend(), async (input, options) => {
    const url = String(input);
    if (url === file) {
      assert.equal(new Headers(options?.headers).has("Zotero-API-Key"), false);
      if (mutate) version++;
      return new Response("%PDF-1.7\nsynthetic\n%%EOF");
    }
    if (url.endsWith("/keys/current")) return Response.json({ userID: 1, access: {} });
    if (url.endsWith("/file")) return Response.redirect(file, 302);
    const item = {
      key,
      version,
      data: {
        itemType: "attachment",
        parentItem: parent,
        contentType: "application/pdf",
        linkMode: "imported_file",
      },
    };
    return Response.json(url.includes("/children?") ? [item, { data: { itemType: "note" } }] : item);
  });
  await service.connect("x".repeat(32));
  const list = await service.rpc(project, "zotero.pdf.list", {
    connection,
    parent,
  });
  assert.equal(list.length, 1);
  const save = () =>
    service.rpc(
      project,
      "zotero.pdf.import",
      {
        connection,
        parent,
        key,
        version,
        server: "web",
        citationId,
        expectedRevision: 1,
      },
      "pdf",
    );
  await assert.rejects(save(), /attachment changed/);
  assert.equal(project.events.length, 1);
  mutate = false;
  const result = await save();
  assert.equal(project.bytes(result.pdfDigest).toString(), "%PDF-1.7\nsynthetic\n%%EOF");
  project.verify();
});
test("Zotero remembers agreed fields across restarts and requires a reviewed conflict", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-zotero-base-"));
  const db = path.join(dir, "receipts.sqlite");
  const project = new Project(dir);
  let title = "First",
    date = "2001",
    version = 2,
    server = "one";
  const open = () =>
    new Zotero(
      new InMemoryKeychainBackend(),
      async url =>
        String(url).endsWith("/api/")
          ? new Response("", {
              headers: {
                "Zotero-API-Version": "3",
                "Zotero-Server-ID": server,
              },
            })
          : Response.json({ key: "ABCDEFGH", version, data: { itemType: "book", title, date } }),
      db,
    );
  let service = open();
  t.after(() => {
    service.close();
    project.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const citationId = "source";
  const preview = () =>
    service.rpc(project, "zotero.sync.preview", {
      connection: { channel: "desktop", library: "users/0" },
      citationId,
      key: "ABCDEFGH",
      direction: "import",
    });
  const apply = (plan: any, resolveConflicts = false) =>
    service.rpc(project, "zotero.sync.apply", { planId: plan.planId, resolveConflicts }, crypto.randomUUID());
  await apply(await preview());
  paperRpc(
    project,
    "citation.update",
    {
      citationId,
      expectedRevision: 1,
      source: { citeKey: citationId, title: "Local", year: date, arxiv: "2401.12345" },
    },
    "local",
  );
  service.close();
  service = open();
  await assert.rejects(
    service.rpc(project, "zotero.sync.preview", {
      connection: { channel: "desktop", library: "users/0" },
      citationId: "duplicate",
      key: "ABCDEFGH",
      direction: "import",
    }),
    /Already linked/,
  );
  date = "2002";
  version++;
  const independent = await preview();
  assert.equal(independent.baseVersion, 2);
  assert.deepEqual(independent.retained, ["title"]);
  const merged = await apply(independent);
  assert.equal(merged.title, "Local");
  assert.equal(merged.year, date);
  assert.equal(merged.arxiv, "2401.12345");
  title = "Changed";
  version++;
  const conflict = await preview();
  assert.deepEqual(conflict.conflicts, ["title"]);
  await assert.rejects(apply(conflict), /Review Zotero/);
  assert.equal(paperRpc(project, "citation.get", { citationId }).title, "Local");
  assert.equal((await apply(conflict, true)).title, title);
  assert.deepEqual((await preview()).conflicts, []);
  server = "two";
  assert.equal((await preview()).baseVersion, undefined);
});

test("Zotero patches only reviewed bibliography fields and keeps precise dates and independent remote edits", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-patch-"));
  const project = new Project(root);
  const keys = new InMemoryKeychainBackend();
  keys.set("WEB", "k".repeat(32));
  const data = {
    itemType: "journalArticle",
    title: "Original",
    publicationTitle: "Old journal",
    date: "2020-01-31",
    url: "https://example.org/a",
    DOI: "10.1000/test",
    creators: [{ creatorType: "author", lastName: "Smith", firstName: "A" }],
  };
  const patches: unknown[] = [];
  const service = new Zotero(keys, async (_, init) => {
    if (init?.method === "PATCH") {
      assert.equal(new Headers(init.headers).get("If-Unmodified-Since-Version"), "5");
      patches.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 204 });
    }
    return Response.json({ version: 5, data });
  });
  t.after(() => {
    service.close();
    project.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const input = { connection: { channel: "web", library: "users/1" }, key: "ABCDEFGH", citationId: "paper" };
  const preview = (direction = "send") => service.rpc(project, "zotero.sync.preview", { ...input, direction });
  const apply = (plan: any, resolveConflicts = false) =>
    service.rpc(project, "zotero.sync.apply", { planId: plan.planId, resolveConflicts }, crypto.randomUUID());
  await apply(await preview("import"));
  const edit = (expectedRevision: number, url: string) =>
    paperRpc(
      project,
      "citation.update",
      {
        citationId: "paper",
        expectedRevision,
        source: {
          citeKey: "paper",
          title: "Original",
          year: "2023",
          journal: "New journal",
          doi: "10.1000/new",
          url,
          authors: "Other author",
        },
      },
      crypto.randomUUID(),
    );
  edit(1, "");
  data.title = "Remote edit";
  data.DOI = "";
  const first = await preview();
  assert.deepEqual(first.change, { publicationTitle: "New journal", DOI: "10.1000/new" });
  assert.deepEqual(first.before, { publicationTitle: "Old journal", DOI: "" });
  assert.deepEqual(first.skipped, ["title", "year", "url"]);
  assert.deepEqual(first.conflicts, ["doi"]);
  await assert.rejects(apply(first), /field conflicts/);
  assert.equal(patches.length, 0);
  await apply(first, true);
  assert.deepEqual(patches, [first.change]);
  paperRpc(
    project,
    "citation.confirmReading",
    { citationId: "paper", expectedRevision: 2, locator: "p. 1" },
    crypto.randomUUID(),
  );
  await assert.rejects(preview(), /already sent/);
  edit(3, "https://example.org/b");
  Object.assign(data, first.change, { date: "2020" });
  const second = await preview();
  assert.deepEqual(second.change, { date: "2023", url: "https://example.org/b" });
  assert.deepEqual(second.conflicts, []);
  await apply(second);
  assert.deepEqual(patches, [first.change, second.change]);
});

test("Zotero recovers a lost PATCH response after restart by exact readback without resending", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-readback-"));
  const project = new Project(path.join(root, "project"));
  const db = path.join(root, "receipts.sqlite");
  const keys = new InMemoryKeychainBackend();
  keys.set("WEB", "w".repeat(32));
  const key = "ABCDEFGH";
  let writes = 0,
    reads = 0,
    version = 5,
    name = "Old";
  const mock: typeof fetch = async (_, init) => {
    if (init?.method === "PATCH") {
      writes++;
      throw Error("lost response");
    }
    reads++;
    return Response.json({ key, version, data: { name } });
  };
  let service = new Zotero(keys, mock, db);
  t.after(() => {
    service.close();
    project.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const input = {
    connection: { channel: "web", library: "users/1" },
    direction: "send",
    kind: "collection",
    key,
    name: "Revised",
  };
  const { planId } = await service.rpc(project, "zotero.sync.preview", input);
  const apply = () => service.rpc(project, "zotero.sync.apply", { planId }, "zotero-" + planId);
  await assert.rejects(apply(), /lost response/);
  service.close();
  service = new Zotero(keys, mock, db);
  const check = () => service.rpc(project, "zotero.sync.receipt", { planId });
  await assert.rejects(apply(), /awaiting reconciliation/);
  name = input.name;
  await assert.rejects(check(), /conflict/);
  version++;
  name = "Unrelated";
  await assert.rejects(check(), /conflict/);
  name = input.name;
  const expected = { key, version, reconciled: true };
  assert.deepEqual(await check(), expected);
  const count = reads;
  assert.deepEqual(await check(), expected);
  assert.deepEqual(await apply(), expected);
  assert.equal(reads, count);
  assert.equal(writes, 1);
});

test("Lost create receipt recovers by client key, never posts twice or dispatches to another channel", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-create-"));
  const p = new Project(path.join(dir, "project"));
  const db = path.join(dir, "host.sqlite");
  const keys = new InMemoryKeychainBackend();
  keys.set("WEB", "x".repeat(32));
  let writes = 0,
    item: any;
  const mock: typeof fetch = async (url, init) => {
    if (init?.method === "POST") {
      writes++;
      [item] = JSON.parse(String(init.body));
      assert.equal(item.version, 0);
      assert.match(item.key, /^[A-Z0-9]{8}$/);
      throw Error("response lost");
    }
    assert.ok(String(url).endsWith("/items/" + item.key));
    return Response.json({ key: item.key, version: 22, data: item });
  };
  let z = new Zotero(keys, mock, db);
  t.after(() => {
    z.close();
    p.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const citationId = "new";
  paperRpc(
    p,
    "citation.create",
    { citationId, expectedRevision: 0, source: { citeKey: "new", title: "Synthetic", authors: "QA" } },
    "init",
  );
  const input = { citationId, connection: { channel: "web", library: "users/1" }, direction: "send" };
  const preview = () => z.rpc(p, "zotero.sync.preview", input);
  const { planId } = await preview();
  const apply = () => z.rpc(p, "zotero.sync.apply", { planId }, "zotero-" + planId);
  await assert.rejects(apply(), /response lost/);
  z.close();
  z = new Zotero(keys, mock, db);
  await assert.rejects(preview(), /awaiting reconciliation/);
  const result = await z.rpc(p, "zotero.sync.receipt", { planId });
  assert.deepEqual(result, { key: item.key, version: 22, reconciled: true });
  assert.deepEqual(await apply(), result);
  await assert.rejects(preview(), /already sent/);
  assert.equal(writes, 1);
});
