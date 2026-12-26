// What the sources of a project must keep while they move out of `host.ts` (R3, #63): `library.*`, `citation.*` and
// `zotero.*`. Which client may do what, what is checked first, what the methods below a prefix get, which request ID gets
// into the journal, and that a refused request leaves nothing behind. What the methods themselves do is in
// library-attachments.test.ts, citation-*.test.ts and zotero-*.test.ts. Nothing here asks Zotero or the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Zotero } from "../apps/server/src/zotero.ts";
import type { Project } from "../packages/storage/src/index.ts";
import { dataHost } from "./data-fixture.ts";
import { pdfFixture } from "./pdf-fixture.ts";

const closed = { projectId: "closed" };
const DOI = "10.0000/example";
const source = (citeKey: string, more = {}) => ({ citeKey, title: `Paper ${citeKey}`, ...more });

/** A host with the source `s` at revision 1. */
async function libraryHost(t: Parameters<typeof dataHost>[0]) {
  const host = await dataHost(t);
  const add = (citationId: string, more = {}) =>
    host.ipc.call(
      "citation.create",
      { citationId, expectedRevision: 0, source: source(citationId, more) },
      { requestId: `create-${citationId}` },
    );
  await add("s", { doi: DOI, original: "@article{s}" });
  const pdf = path.join(host.base, "paper.pdf");
  fs.writeFileSync(pdf, pdfFixture());
  return { ...host, add, pdf };
}

const last = (project: Project) => {
  const { requestId, type } = project.events.at(-1)!;
  return [requestId, type];
};

test("a PDF of this computer is imported only over IPC and with a request ID, and a refused one leaves nothing", async t => {
  const { base, ipc, ws, pdf, project, written } = await libraryHost(t);
  const before = written();
  const input = { citationId: "s", expectedRevision: 1, file: pdf };
  const local = ["UNAUTHORIZED", "Local PDF import requires a request ID"];
  assert.deepEqual(await ws.refused("library.attachment.import", input, { requestId: "pdf" }), local);
  assert.deepEqual(await ipc.refused("library.attachment.import", input), local);
  // The client is checked before the file.
  assert.deepEqual(await ws.refused("library.attachment.import", { file: 1 }, { requestId: "pdf" }), local);
  assert.deepEqual(await ipc.refused("library.attachment.import", { file: 1 }), local);
  // The project is checked before the client.
  assert.equal((await ws.refused("library.attachment.import", input, closed))[0], "PROJECT_NOT_OPEN");

  const refused = (params: object) => ipc.refused("library.attachment.import", params, { requestId: "pdf" });
  const notFile = ["SERVICE_ERROR", "Expected regular file"];
  for (const file of [undefined, null, 1, [pdf], base]) assert.deepEqual(await refused({ ...input, file }), notFile);
  const [code, message] = await refused({ ...input, file: path.join(base, "none.pdf") });
  assert.equal(code, "SERVICE_ERROR");
  assert.match(message, /ENOENT/);
  // The file is checked before the other params.
  assert.deepEqual(await refused({ file: base }), notFile);
  assert.equal((await refused({ file: pdf }))[0], "SERVICE_ERROR");
  const text = path.join(base, "text.pdf");
  fs.writeFileSync(text, "text");
  assert.deepEqual(await refused({ ...input, file: text }), ["SERVICE_ERROR", "Invalid PDF envelope"]);
  assert.deepEqual(written(), before);

  // Only the source and its revision go on, so a param that the import does not know is ignored.
  const record = await ipc.call("library.attachment.import", { ...input, more: 1 }, { requestId: "pdf" });
  assert.deepEqual(last(project), ["pdf", "LibraryAttachmentRegistered"]);
  assert.equal(record.citationId, "s");
  assert.equal(record.citationRevision, 1);
  assert.equal(record.size, fs.statSync(pdf).size);
  // The same request again, now with its ID in the params.
  const events = project.events.length;
  assert.deepEqual(await ipc.call("library.attachment.import", { ...input, requestId: "pdf" }), record);
  assert.equal(project.events.length, events);
  assert.deepEqual(await refused({ ...input, expectedRevision: 2 }), ["REQUEST_ID_REUSED", "Different attachment"]);
});

test("a PDF is stored only if its import is accepted, and a repeated request gets the first answer", async t => {
  const { base, add, ipc, pdf, project, written } = await libraryHost(t);
  await add("other");
  const input = { citationId: "s", expectedRevision: 1, file: pdf };
  const importPdf = (requestId: string, more = {}) =>
    ipc.call("library.attachment.import", { ...input, ...more }, { requestId });
  const refused = (requestId: string, more = {}) =>
    ipc.refused("library.attachment.import", { ...input, ...more }, { requestId });
  const changed = ["REVIEW_CONFLICT", "Source changed"];
  const reused = ["REQUEST_ID_REUSED", "Different attachment"];

  let before = written();
  assert.deepEqual(await refused("pdf", { expectedRevision: 2 }), changed);
  assert.equal((await refused("pdf", { citationId: "none" }))[0], "INVALID_REQUEST");
  assert.deepEqual(await refused("create-s"), reused);
  assert.deepEqual(written(), before);

  const record = await importPdf("pdf");
  before = written();
  const otherPdf = path.join(base, "other.pdf");
  fs.writeFileSync(otherPdf, Buffer.concat([pdfFixture(), Buffer.from("\n%%EOF\n")]));
  assert.deepEqual(await refused("pdf", { file: otherPdf }), reused);
  assert.deepEqual(await refused("pdf", { citationId: "other" }), reused);
  assert.deepEqual(await importPdf("again"), record, "the same PDF of the same source is there once");
  assert.deepEqual(written(), before);

  const update = { citationId: "s", expectedRevision: 1, source: source("s", { title: "New" }) };
  await ipc.call("citation.update", update, { requestId: "revise" });
  before = written();
  assert.deepEqual(await importPdf("pdf"), record, "also when the source has changed since");
  assert.deepEqual(await refused("later"), changed);
  assert.deepEqual(await refused("later", { file: otherPdf }), changed);
  assert.deepEqual(written(), before);

  // The source changes while the file is stored.
  const { rename } = fsp;
  const mocked = t.mock.method(fsp, "rename", async (from: string, to: string) => {
    await rename(from, to);
    if (!to.includes("objects")) return;
    mocked.mock.restore();
    await ipc.call("citation.update", { ...update, expectedRevision: 2 }, { requestId: "meanwhile" });
  });
  assert.deepEqual(await refused("later", { expectedRevision: 2, file: otherPdf }), changed);
  assert.deepEqual(last(project), ["meanwhile", "CitationRevisionRecorded"]);
});

test("the other methods of attachments take both clients, and do not fall through to the citations", async t => {
  const { ipc, ws, pdf, written } = await libraryHost(t);
  const input = { citationId: "s", expectedRevision: 1, file: pdf };
  const record = await ipc.call("library.attachment.import", input, { requestId: "pdf" });
  const before = written();
  const unknown = ["SERVICE_ERROR", "Unknown PDF attachment"];
  for (const { name, call, refused } of [ipc, ws]) {
    assert.deepEqual(await call("library.attachment.list", { citationId: "s" }), [record], name);
    // The request ID of another request does not matter to a method that only reads.
    const meta = { requestId: "pdf" };
    assert.deepEqual(await call("library.attachment.list", { citationId: "s" }, meta), [record], name);
    assert.deepEqual(await call("library.attachment.materials", { citationId: "s" }), { items: [], next: null }, name);
    assert.deepEqual(await call("library.attachment.verify", record), { ...record, verified: true }, name);
    const { bytes, total } = await call("library.attachment.open", record);
    assert.deepEqual([bytes, total], [fs.readFileSync(pdf, "base64"), record.size], name);
    for (const method of ["library.attachment.open", "library.attachment.nope", "library.attachment."])
      assert.deepEqual(await refused(method), unknown, `${method} ${name}`);
    // Also with the params that decide between the rules below.
    assert.deepEqual(await refused("library.attachment.nope", { manuscriptId: "m", limit: 1 }), unknown, name);
    const action = ["SERVICE_ERROR", "Unknown attachment action"];
    assert.deepEqual(await refused("library.attachment.nope", record), action, name);
  }
  assert.deepEqual(written(), before);
});

test("library.search: a limit gives a page, and is checked before the project", async t => {
  const { ipc, ws, add, written } = await libraryHost(t);
  await add("other");
  const before = written();
  for (const { name, call, refused } of [ipc, ws]) {
    // Without a limit: the whole records.
    const all = await call("library.search");
    assert.deepEqual(
      all.map((c: { citationId: string; original: string }) => [c.citationId, c.original]),
      [
        ["s", "@article{s}"],
        ["other", ""],
      ],
      name,
    );
    assert.deepEqual(await call("library.search", { search: " PAPER S " }), [all[0]], name);
    assert.deepEqual(await call("library.search", { search: "paper s", offset: 1 }), [all[0]], name);

    const { original, ...entry } = all[0];
    const found = { items: [entry], offset: 0, total: 1, librarySize: 2 };
    assert.deepEqual(await call("library.search", { search: " PAPER S ", limit: 1 }), found, name);
    // The defaults of the page.
    assert.deepEqual(await call("library.search", { limit: 1 }), { ...found, total: 2 }, name);
    assert.equal((await call("library.search", { search: " ", limit: 1, offset: 1 })).offset, 1, name);

    for (const [params, message] of [
      [{ limit: 0 }, /^limit: /],
      [{ limit: null }, /^limit: /],
      [{ limit: 101 }, /^limit: /],
      [{ limit: 1, search: 1 }, /^search: /],
      [{ limit: 1, more: 1 }, /more/],
    ] as const)
      for (const meta of [{}, closed]) {
        const [code, text] = await refused("library.search", params, meta);
        assert.equal(code, "INVALID_REQUEST", name);
        assert.match(text, message, name);
      }
    for (const params of [{}, { limit: 1 }])
      assert.equal((await refused("library.search", params, closed))[0], "PROJECT_NOT_OPEN", name);

    // Only this name has pages: another one below `library.` has the answer of the documents.
    assert.equal((await refused("library.search.more", { limit: 0 }))[0], "SERVICE_ERROR", name);

    // A page does not look at the request ID; the search without a limit does.
    const meta = { requestId: "create-s" };
    assert.deepEqual(await call("library.search", { search: "paper s", limit: 1 }, meta), found, name);
    assert.deepEqual(await refused("library.search", {}, meta), ["REQUEST_ID_REUSED", "Different request"], name);
  }
  assert.deepEqual(written(), before);
});

test("citation.verify: params, project, revision, registry, revision again; it writes nothing", async t => {
  const { ipc, ws, written } = await libraryHost(t);
  const asked: string[] = [];
  let answer = async () => {};
  t.mock.method(globalThis, "fetch", async (url: string) => {
    asked.push(url);
    await answer();
    return Response.json({ message: { DOI, title: ["Paper s"] } });
  });
  const input = { citationId: "s", expectedRevision: 1, provider: "Crossref" };
  const changed = ["INVALID_REQUEST", "Citation revision changed"];
  const before = written();
  for (const { name, call, refused } of [ipc, ws]) {
    for (const meta of [{}, closed]) {
      const [code, message] = await refused("citation.verify", { ...input, provider: "none" }, meta);
      assert.equal(code, "INVALID_REQUEST", name);
      assert.match(message, /^provider: /, name);
      assert.match((await refused("citation.verify", { ...input, more: 1 }, meta))[1], /more/, name);
    }
    assert.equal((await refused("citation.verify", input, closed))[0], "PROJECT_NOT_OPEN", name);
    const missing = ["INVALID_REQUEST", "Missing source"];
    assert.deepEqual(await refused("citation.verify", { ...input, citationId: "none" }), missing, name);
    assert.deepEqual(await refused("citation.verify", { ...input, expectedRevision: 2 }), changed, name);
    assert.deepEqual(asked, [], name);

    // The request ID is that of another request: it is not looked at.
    const report = await call("citation.verify", input, { requestId: "create-s" });
    assert.deepEqual([report.citationId, report.revision, report.provider, report.id], ["s", 1, "Crossref", DOI], name);
    const title = { field: "title", local: "Paper s", remote: "Paper s", status: "match" };
    assert.deepEqual(report.comparisons[0], title, name);
    assert.deepEqual(asked.splice(0), ["https://api.crossref.org/works/" + encodeURIComponent(DOI)], name);
  }
  assert.deepEqual(written(), before);

  const update = { citationId: "s", expectedRevision: 1, source: source("s", { doi: DOI, title: "New" }) };
  answer = () => ws.call("citation.update", update, { requestId: "update" });
  assert.deepEqual(await ipc.refused("citation.verify", input), changed);
  assert.equal(asked.length, 1);
  answer = () => Promise.reject(new Error("No network"));
  const offline = ["SERVICE_ERROR", "No network"];
  assert.deepEqual(await ipc.refused("citation.verify", { ...input, expectedRevision: 2 }), offline);
});

test("citations take both clients; a change needs a request ID, which gets into the journal and answers again", async t => {
  const { ipc, ws, project, written } = await libraryHost(t);
  for (const { name, call, refused } of [ipc, ws]) {
    const input = { citationId: name.replace(" ", "-"), expectedRevision: 0, source: source(name.slice(-2)) };
    const before = written();
    assert.deepEqual(await refused("citation.create", input), ["INVALID_REQUEST", "requestId required"], name);
    const conflict = ["REVIEW_CONFLICT", "Document or evidence changed"];
    assert.deepEqual(
      await refused("citation.create", { ...input, expectedRevision: 1 }, { requestId: name }),
      conflict,
      name,
    );
    assert.deepEqual(await refused("citation.nope", input, { requestId: name }), [
      "INVALID_REQUEST",
      "Invalid source action",
    ]);
    assert.deepEqual(written(), before, name);

    // The ID in `meta` counts, not the one in the params.
    const params = { ...input, requestId: "in the params" };
    const created = await call("citation.create", params, { requestId: name });
    assert.deepEqual(last(project), [name, "CitationRevisionRecorded"]);
    const events = project.events.length;
    assert.deepEqual(await call("citation.create", params, { requestId: name }), created, name);
    const reused = ["REQUEST_ID_REUSED", "Different request"];
    assert.deepEqual(await refused("citation.create", input, { requestId: name }), reused, name);
    assert.deepEqual(await call("citation.get", input), created, name);
    assert.equal(project.events.length, events, name);

    const reading = { ...input, expectedRevision: 1, locator: "p. 5", requestId: `${name}, read` };
    await call("citation.confirmReading", reading);
    assert.deepEqual(last(project), [`${name}, read`, "CitationReadingConfirmed"]);
  }
});

test("Zotero answers only over IPC, also for an unknown method; only its status and its key need no project", async t => {
  const { ipc, ws, project, projectId, written } = await dataHost(t);
  const calls: unknown[][] = [];
  for (const name of ["status", "connect"] as const)
    t.mock.method(Zotero.prototype, name, async (...args: unknown[]) => {
      calls.push([name, ...args]);
      return { called: name };
    });
  const rpc = t.mock.method(Zotero.prototype, "rpc", async (of: Project, ...args: unknown[]) => {
    calls.push([of === project, ...args]);
    return { called: "rpc" };
  });
  const before = written();
  const local = ["UNAUTHORIZED", "Trusted local connection required"];
  const methods = ["zotero.status", "zotero.connect", "zotero.search", "zotero.sync.apply", "zotero.nope", "zotero."];
  for (const method of methods)
    for (const meta of [{}, closed]) assert.deepEqual(await ws.refused(method, { key: "k" }, meta), local, method);
  assert.deepEqual(calls, []);

  assert.deepEqual(await ipc.call("zotero.status", { key: "k" }, closed), { called: "status" });
  assert.deepEqual(await ipc.call("zotero.connect", { key: "k", more: 1 }, closed), { called: "connect" });
  assert.deepEqual(calls.splice(0), [["status"], ["connect", "k"]]);
  for (const method of ["zotero.search", "zotero.status.more", "zotero.nope", "zotero."]) {
    assert.equal((await ipc.refused(method, {}, closed))[0], "PROJECT_NOT_OPEN", method);
    // The params as they came, and the request ID of `meta` before that of the params.
    const params = { manuscriptId: "m", requestId: "a" };
    assert.deepEqual(await ipc.call(method, params, { requestId: "b" }), { called: "rpc" }, method);
    await ipc.call(method, { projectId, requestId: "a" }, { projectId: undefined });
    await ipc.call(method);
    assert.deepEqual(
      calls.splice(0),
      [
        [true, method, params, "b"],
        [true, method, { projectId, requestId: "a" }, "a"],
        [true, method, {}, undefined],
      ],
      method,
    );
  }

  // The real one refuses these before it asks Zotero.
  rpc.mock.restore();
  const planId = "00000000-0000-4000-8000-000000000000";
  for (const method of ["zotero.sync.apply", "zotero.sync.cancel"]) {
    assert.deepEqual(await ipc.refused(method, { planId }), ["SERVICE_ERROR", "Missing Zotero request ID"], method);
    const expired = ["SERVICE_ERROR", "Expired Zotero plan"];
    assert.deepEqual(await ipc.refused(method, { planId }, { requestId: "z" }), expired, method);
  }
  assert.equal(await ipc.call("zotero.sync.receipt", { planId }), null);
  for (const method of ["zotero", "Zotero.status", "my.zotero.status"])
    for (const { refused } of [ipc, ws])
      assert.deepEqual(await refused(method), ["INVALID_REQUEST", `Unsupported host method: ${method}`]);
  assert.deepEqual(written(), before);
});
