// What the manuscripts must keep while they move out of `host.ts` (R3, #63): `manuscript.*`, `tex.*`, `publication.*`,
// `graph.epistemic.*`, `graph.branch.*` and `graph.deadEnd.*`. Two generations of manuscripts share their prefix, and the
// params decide which one answers. Which client may export, which request ID gets into the journal, when a PDF is
// compiled, and that a refused request leaves nothing behind. What the methods themselves do is in manuscript-*.test.ts
// and scientific-graph.test.ts. The TeX engine is replaced, so the tests are the same on every system.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { storeSnapshot } from "../apps/server/src/comparisonSnapshot.ts";
import { comparisonSnapshotInput, digest } from "../packages/contracts/src/index.ts";
import type { Project } from "../packages/storage/src/index.ts";
import { compiled, engine, KIT, PDF } from "./tex-stub.ts";

registerHooks({
  resolve: (name, context, next) =>
    name.endsWith("/texRuntime.ts")
      ? next("./tex-stub.ts", { ...context, parentURL: import.meta.url })
      : next(name, context),
});
// Only now: the imports at the top of a file are resolved before its first line runs.
const { dataHost, quantity, seedResult } = await import("./data-fixture.ts");
const { snapshotEvidence } = await import("../apps/server/src/paper.ts");

type Host = Awaited<ReturnType<typeof dataHost>>;
type Client = Host["ipc"];

const closed = { projectId: "closed" };
const localOnly = ["UNAUTHORIZED", "Local export only"];
const reused = ["REQUEST_ID_REUSED", "Different request"];
const conflict = ["REVIEW_CONFLICT", "Document or evidence changed"];
const unsupported = (method: string) => ["INVALID_REQUEST", `Unsupported host method: ${method}`];

const last = (project: Project) => {
  const { requestId, type } = project.events.at(-1)!;
  return [requestId, type];
};

/** Commits the accepted result `R1` with the period `T`. */
function seedAccepted(project: Project, value = 2) {
  seedResult(project, "R1", [quantity(project, "T", value)]);
  project.commit({
    type: "Accepted",
    requestId: "accept",
    data: { attempt: "R1", expectedTarget: project.target, expectedAccepted: project.accepted },
  });
}

/** Creates the manuscript `m`, and returns the params that name its revision. */
async function createDocument({ call }: Client, text: string) {
  const id = { manuscriptId: "m" };
  const document = { title: "Study", text };
  await call("manuscript.document.create", { ...id, expectedRevision: 0, document }, { requestId: "document" });
  const { revision, baseDigest, allowed } = await call("manuscript.document.get", id);
  assert.equal(allowed, true);
  return { ...id, expectedRevision: revision, baseDigest };
}

/** The manuscript `m` cites the page of a source that its author has read. `revise` changes that source. */
async function cited({ ipc }: Host) {
  const source = { citeKey: "s", title: "Source" };
  await ipc.call("citation.create", { citationId: "s", expectedRevision: 0, source }, { requestId: "source" });
  const reading = { citationId: "s", expectedRevision: 1, locator: "p. 5" };
  await ipc.call("citation.confirmReading", reading, { requestId: "reading" });
  const doc = await createDocument(ipc, "See [@s, p. 5].");
  const update = { citationId: "s", expectedRevision: 2, source: { ...source, title: "New" } };
  return { doc, revise: () => ipc.call("citation.update", update, { requestId: "revise" }) };
}

/** The manuscript `m` shows a comparison with a result of the project `peer`, which is open too. */
async function linked(host: Host) {
  const { project, server, base, ipc } = host;
  const peer = server.openProject(path.join(base, "peer")).project;
  seedAccepted(peer, 3);
  const sides = [project, peer].map(of => ({ of, ...snapshotEvidence(of, { attemptId: "R1", artifactId: "T" }) }));
  const refs = sides.map(({ of, binding: b }) => ({
    projectId: of.projectId,
    attemptId: b.attemptId,
    artifactId: b.artifactId,
    inputRevision: b.inputRevision,
    digest: b.artifactDigest,
    kind: b.kind,
  }));
  const { snapshotId } = storeSnapshot(project, "snapshot", comparisonSnapshotInput.parse({ refs }), {
    ownerProjectId: project.projectId,
    allowed: true,
    refs,
    evidence: sides.map(({ of: _, ...side }) => side),
    quantity: { unitsCompatible: true, delta: 1, deltaUnit: "s" },
  });
  return { doc: await createDocument(ipc, `{{comparison-current:${snapshotId}}}`), peer };
}

test("the ID of a document decides between the two generations of manuscripts", async t => {
  const { ipc, ws, written } = await dataHost(t);
  const before = written();
  const head = { expectedRevision: 1, baseDigest: "0".repeat(64) };
  const binding = { key: "T", attemptId: "R1", artifactId: "T" };
  // Methods of both: the params of a document, and those of a fragment.
  const both: [method: string, document: object, fragment: object][] = [
    ["manuscript.bind", { ...head, binding }, { attemptId: "R1", artifactId: "T" }],
    ["manuscript.proposeUpdate", { ...head, key: "T" }, {}],
    ["manuscript.acceptUpdate", { ...head, key: "T" }, {}],
    ["manuscript.keepPrevious", { ...head, key: "T" }, {}],
    ["manuscript.markHistorical", { ...head, key: "T", reason: "Old" }, {}],
  ];
  const older = ["INVALID_REQUEST", "requestId required"];
  for (const { name, call, refused } of [ipc, ws]) {
    for (const [method, more, rest] of both) {
      const label = `${method} ${name}`;
      const document = { manuscriptId: "none", ...more };
      const fragment = { fragmentId: "f", ...rest };
      assert.deepEqual(await refused(method, document), conflict, label);
      assert.deepEqual(await refused(method, fragment), older, label);
      // Not a fragment, although no document has this ID.
      for (const manuscriptId of [null, "", 0, false])
        assert.match((await refused(method, { ...fragment, manuscriptId }))[1], /^manuscriptId must /, label);
      // The fields of one are unknown to the other.
      assert.match((await refused(method, { ...document, fragmentId: "f" }))[1], /^Unknown field: fragmentId$/, label);
      assert.match((await refused(method, { ...fragment, baseDigest: "x" }))[1], /^Unknown field: baseDigest$/, label);
      for (const params of [fragment, document, {}])
        assert.equal((await refused(method, params, closed))[0], "PROJECT_NOT_OPEN", label);
    }
    assert.deepEqual(await call("manuscript.list"), [], name);
    assert.deepEqual(await call("manuscript.document.list"), [], name);
    assert.deepEqual(await call("publication.list"), [], name);
    assert.deepEqual(await call("graph.epistemic.list"), [], name);
    for (const method of [
      "library",
      "library.nope",
      "library.search.more",
      "citation",
      "publication",
      "publication.nope",
      "publication.",
      "manuscript",
      "manuscript.",
      "manuscript.nope",
      "manuscript.document",
      "manuscript.document.nope",
      "manuscript.document.",
      "manuscript.documents.list",
      "manuscript.revision.nope",
      "manuscript.draft.nope",
      "manuscript.binding.nope",
      "manuscript.validate.more",
      "manuscripts.list",
      "graph.branch",
      "graph.branch.nope",
      "graph.branches.list",
      "graph.deadEnd",
      "graph.deadEnd.nope",
      "graph.epistemic",
      "graph.epistemic.",
      "graph.epistemic.nope",
      "tex.nope",
      "tex.",
      "tex.compile.more",
      "tex.status.more",
      "Manuscript.list",
      "my.manuscript.list",
      "my.citation.list",
      "my.graph.epistemic.list",
    ])
      assert.deepEqual(await refused(method, { manuscriptId: "none" }), unsupported(method), name);
  }
  assert.deepEqual(written(), before);
});

test("a change takes both clients and puts its request ID into the journal; a refused one leaves nothing", async t => {
  const { ipc, ws, project, written } = await dataHost(t, seedAccepted);
  const binding = { attemptId: "R1", artifactId: "T" };
  const document = { title: "Study", text: "" };
  for (const { name, call, refused } of [ipc, ws]) {
    const id = name.replace(" ", "-");
    const node = (nodeId: string, more: object) => ({
      nodeId: `${id}-${nodeId}`,
      title: "Node",
      reason: "Why",
      ...more,
    });
    const changes: [method: string, params: object, event: string][] = [
      ["graph.epistemic.record", { nodeId: id, kind: "hypothesis", label: "H" }, "EpistemicNodeRecorded"],
      ["graph.deadEnd.record", node("end", { from: `ep:${id}:1` }), "ResearchBranchCreated"],
      ["graph.branch.create", node("branch", { from: `paper:dead_end:${id}-end:1` }), "ResearchBranchCreated"],
      ["manuscript.bind", { fragmentId: id, ...binding }, "EpistemicNodeRecorded"],
      ["manuscript.document.create", { manuscriptId: id, expectedRevision: 0, document }, "ManuscriptCreated"],
    ];
    for (const [i, [method, params, event]] of changes.entries()) {
      const label = `${method} ${name}`;
      const requestId = `${id}/${i}`;
      const before = written();
      assert.deepEqual(await refused(method, params), ["INVALID_REQUEST", "requestId required"], label);
      assert.deepEqual(await refused(method, params, { requestId: "accept" }), reused, label);
      assert.deepEqual(written(), before, label);
      const result = await call(method, { ...params, requestId: "in the params" }, { requestId });
      assert.deepEqual(last(project), [requestId, event], label);
      const after = written();
      assert.deepEqual(await refused(method, params, { requestId }), reused, label);
      const again = await call(method, { ...params, requestId: "in the params" }, { requestId });
      assert.deepEqual(again.nodeId ?? again, result.nodeId ?? result, label);
      assert.deepEqual(written(), after, label);
    }
    // Without `meta`, the ID in the params counts.
    const { revision, baseDigest } = await call("manuscript.document.get", { manuscriptId: id });
    const at = { manuscriptId: id, expectedRevision: revision, baseDigest };
    const bind = { ...at, binding: { key: "T", ...binding }, requestId: `${id}/bind` };
    assert.equal((await call("manuscript.bind", bind)).text, "{{result:T}}", name);
    assert.deepEqual(last(project), [`${id}/bind`, "ManuscriptRevisionCommitted"], name);
    assert.equal((await call("manuscript.list")).length, name === ipc.name ? 1 : 2, name);
  }
});

test("manuscript.export: only over IPC, before anything else; the ID of a document decides what is exported", async t => {
  const host = await dataHost(t, seedAccepted);
  const { ipc, ws, base, project, written } = host;
  const { doc } = await cited(host);
  await ipc.call("manuscript.bind", { fragmentId: "f", attemptId: "R1", artifactId: "T" }, { requestId: "fragment" });
  const before = written();
  const files = fs.readdirSync(base);
  const dest = path.join(base, "out");
  for (const params of [{}, { dest }, { ...doc, dest }, { ...doc, dest, includePdf: true }])
    for (const meta of [{ requestId: "export" }, closed])
      assert.deepEqual(await ws.refused("manuscript.export", params, meta), localOnly);
  for (const params of [{}, doc, { ...doc, includePdf: true }])
    assert.equal((await ipc.refused("manuscript.export", params, closed))[0], "PROJECT_NOT_OPEN");
  // Only this method: the others that only read take both clients.
  for (const { name, call } of [ipc, ws]) {
    assert.equal((await call("manuscript.export.preview")).allowed, true, name);
    assert.equal((await call("manuscript.export.preview", doc)).title, "Study", name);
    const source = await call("manuscript.export.source", { ...doc, mode: "final", format: "md" });
    assert.match(source.content, /^# Study/, name);
  }
  const document = { ...doc, dest };
  const needsId = ["INVALID_REQUEST", "requestId required"];
  assert.deepEqual(await ipc.refused("manuscript.export", document), needsId);
  const noPdf = ["INVALID_REQUEST", "includePdf must be a boolean"];
  assert.deepEqual(await ipc.refused("manuscript.export", { ...document, includePdf: 1 }, { requestId: "e" }), noPdf);
  // Fragments have no PDF.
  const unknown = ["INVALID_REQUEST", "Unknown field: includePdf"];
  assert.deepEqual(await ipc.refused("manuscript.export", { dest, includePdf: true }), unknown);
  assert.deepEqual(await ipc.refused("manuscript.export"), ["INVALID_REQUEST", "Local output required"]);
  assert.deepEqual(written(), before);
  assert.deepEqual(fs.readdirSync(base), files);

  // Fragments: no request ID and no event.
  const fragments = await ipc.call("manuscript.export", { dest });
  assert.equal(fragments.dest, dest);
  assert.deepEqual(fs.readdirSync(dest).sort(), [
    "data",
    "export-report.json",
    "manuscript.md",
    "manuscript.tex",
    "provenance.json",
  ]);
  assert.deepEqual(written(), before);
  // The document.
  const paper = { ...doc, dest: path.join(base, "paper") };
  const publication = await ipc.call("manuscript.export", paper, { requestId: "export" });
  assert.deepEqual(last(project), ["export", "PublicationExported"]);
  assert.ok(!("manuscript.pdf" in publication.hashes));
  assert.deepEqual(await ws.call("publication.list"), [publication]);
  assert.deepEqual(compiled, []);
});

test("tex.compile: both clients, final unless the request says draft; it writes nothing", async t => {
  const host = await dataHost(t);
  const { ipc, ws, written } = host;
  const { doc, revise } = await cited(host);
  let before = written();
  for (const { name, call, refused } of [ipc, ws]) {
    assert.deepEqual(await call("tex.status", {}, closed), { available: true, reason: "stub" }, name);
    for (const method of ["tex.compile", "tex.cancel"])
      assert.equal((await refused(method, doc, closed))[0], "PROJECT_NOT_OPEN", `${method} ${name}`);
    const source = await call("manuscript.export.source", { ...doc, mode: "final", format: "tex" });
    // The request ID is that of another request, which does not count.
    assert.deepEqual(await call("tex.compile", doc, { requestId: "source" }), {
      revision: 1,
      kit: KIT,
      sourceDigest: source.sha256,
      digest: digest(PDF),
      pdf: PDF.toString("base64"),
    });
    assert.deepEqual(
      compiled.splice(0).map(c => c.source),
      [source.content],
      name,
    );
    assert.deepEqual(await refused("tex.compile", { ...doc, expectedRevision: 2 }), conflict, name);
    assert.deepEqual(await refused("tex.compile", { ...doc, baseDigest: "other" }), conflict, name);
    assert.equal((await refused("tex.compile"))[0], "INVALID_REQUEST", name);
    assert.equal((await refused("tex.compile", { ...doc, mode: "none" }))[0], "INVALID_REQUEST", name);
    assert.deepEqual(compiled, [], name);
  }
  assert.deepEqual(written(), before);

  // The source changes while the engine works, but the revision of the document does not.
  engine.work = revise;
  t.after(() => (engine.work = () => {}));
  assert.deepEqual(await ipc.refused("tex.compile", { ...doc, mode: "draft" }), [
    "REVIEW_CONFLICT",
    "Document changed",
  ]);
  engine.work = () => {};
  before = written();
  assert.deepEqual(await ipc.refused("tex.compile", doc), ["CANDIDATE_INELIGIBLE", "Unresolved issues"]);
  compiled.length = 0;
  assert.equal((await ipc.call("tex.compile", { ...doc, mode: "draft" })).revision, 1);
  assert.match(compiled.splice(0)[0].source, /DRAFT — 1 unresolved/);
  engine.work = () => Promise.reject(new Error("TeX failed"));
  assert.deepEqual(await ipc.refused("tex.compile", { ...doc, mode: "draft" }), ["SERVICE_ERROR", "TeX failed"]);
  compiled.length = 0;
  assert.deepEqual(written(), before);
});

test(
  "one TeX run for a project, also with a PDF export; tex.cancel ends it, whoever started it",
  { timeout: 20_000 },
  async t => {
    const host = await dataHost(t);
    const { ipc, ws, base, project, server, written } = host;
    const { doc } = await cited(host);
    const peer = server.openProject(path.join(base, "peer")).project;
    const dest = path.join(base, "paper");
    const before = written();
    const files = fs.readdirSync(base);
    const active = ["RESOURCE_LIMIT_EXCEEDED", "TeX already active"];
    t.after(() => (engine.work = () => {}));

    assert.deepEqual(await ws.call("tex.cancel"), { cancelled: false });
    for (const method of ["tex.compile", "manuscript.export"]) {
      const started = Promise.withResolvers<void>();
      engine.work = () => {
        const { signal } = compiled.at(-1)!;
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("TeX cancelled")));
          started.resolve();
        });
      };
      const params = { ...doc, dest, includePdf: true };
      const run = ipc.refused(method, method === "tex.compile" ? doc : params, { requestId: "export" });
      // Or the run has ended: then the next line fails, and nothing waits for ever.
      await Promise.race([started.promise, run]);
      // The run comes before the revision of a second one.
      assert.deepEqual(await ws.refused("tex.compile", { ...doc, expectedRevision: 9 }), active);
      assert.deepEqual(await ipc.refused("tex.compile", doc), active);
      assert.deepEqual(await ipc.refused("manuscript.export", params, { requestId: "second" }), active);
      // An export without a PDF does not need the engine: this one fails for its own reason.
      assert.deepEqual(await ipc.refused("manuscript.export", { ...params, includePdf: false }), [
        "INVALID_REQUEST",
        "requestId required",
      ]);
      // Another project has its own run.
      assert.deepEqual(await ws.call("tex.cancel", {}, { projectId: peer.projectId }), { cancelled: false });
      assert.equal((await ws.refused("tex.compile", doc, { projectId: peer.projectId }))[0], "REVIEW_CONFLICT");
      assert.equal(compiled.at(-1)!.signal.aborted, false);
      // The project can be named by its root too.
      assert.deepEqual(await ws.call("tex.cancel", {}, { projectId: project.root }), { cancelled: true });
      assert.deepEqual(await run, ["SERVICE_ERROR", "TeX cancelled"], method);
      assert.deepEqual(await ws.call("tex.cancel"), { cancelled: false });
      assert.equal(compiled.splice(0).length, 1);
    }
    assert.deepEqual(written(), before);
    assert.deepEqual(fs.readdirSync(base), files);
    engine.work = () => {};
    assert.equal((await ws.call("tex.compile", doc)).revision, 1);
    assert.deepEqual(await ws.call("tex.cancel"), { cancelled: false });
    compiled.length = 0;
  },
);

test("a PDF is exported with its document: compiled once for each request ID, and never for a refused one", async t => {
  const host = await dataHost(t);
  const { ipc, base, project, written } = host;
  const { doc, revise } = await cited(host);
  const params = { ...doc, dest: path.join(base, "paper"), includePdf: true };
  const before = written();
  const files = fs.readdirSync(base);
  const exportPdf = (more = {}, requestId?: string) =>
    ipc.refused("manuscript.export", { ...params, ...more }, { requestId });
  // Answered without the engine: no request ID, one that another request had, an unknown revision.
  assert.deepEqual(await exportPdf(), ["INVALID_REQUEST", "requestId required"]);
  assert.deepEqual(await exportPdf({}, "source"), reused);
  assert.deepEqual(await exportPdf({ expectedRevision: 2 }, "export"), conflict);
  assert.deepEqual([...compiled], []);
  // Refused after the engine.
  const folder = ["INVALID_REQUEST", "Choose a new directory outside project storage"];
  assert.deepEqual(await exportPdf({ dest: base }, "export"), folder);
  engine.work = () => Promise.reject(new Error("TeX failed"));
  t.after(() => (engine.work = () => {}));
  assert.deepEqual(await exportPdf({}, "export"), ["SERVICE_ERROR", "TeX failed"]);
  engine.work = () => {};
  assert.equal(compiled.splice(0).length, 2);
  assert.deepEqual(written(), before);
  assert.deepEqual(fs.readdirSync(base), files);

  const publication = await ipc.call("manuscript.export", params, { requestId: "export" });
  assert.deepEqual(last(project), ["export", "PublicationExported"]);
  assert.equal(publication.mode, "final");
  assert.equal(publication.hashes["manuscript.pdf"], digest(PDF));
  assert.deepEqual(fs.readFileSync(path.join(params.dest, "manuscript.pdf")), PDF);
  assert.deepEqual(
    compiled.splice(0).map(c => digest(c.source)),
    [publication.hashes["manuscript.tex"]],
  );
  // The same request again.
  const events = project.events.length;
  assert.deepEqual(await ipc.call("manuscript.export", params, { requestId: "export" }), publication);
  assert.deepEqual(await exportPdf({ mode: "draft" }, "export"), reused);
  assert.deepEqual(compiled, []);
  assert.equal(project.events.length, events);

  engine.work = revise;
  const draft = { ...params, dest: path.join(base, "draft"), mode: "draft" };
  assert.deepEqual(await exportPdf(draft, "draft"), ["REVIEW_CONFLICT", "Document changed"]);
  assert.equal(fs.existsSync(draft.dest), false);
  assert.deepEqual(last(project), ["revise", "CitationRevisionRecorded"]);
  engine.work = () => {};
  assert.equal((await ipc.call("manuscript.export", draft, { requestId: "draft" })).mode, "draft");
  compiled.length = 0;
});

test("a document reads the other open projects that it links to, also for its PDF", async t => {
  const host = await dataHost(t, seedAccepted);
  const { ipc, ws, base, peer, doc } = { ...host, ...(await linked(host)) };
  const pdf = { ...doc, dest: path.join(base, "paper"), includePdf: true };
  for (const { name, call } of [ipc, ws]) {
    assert.equal((await call("manuscript.validate", doc)).allowed, true, name);
    assert.equal((await call("tex.compile", doc)).revision, 1, name);
  }
  await ipc.call(
    "manuscript.export",
    { ...pdf, dest: path.join(base, "files"), includePdf: false },
    { requestId: "files" },
  );
  assert.ok((await ipc.call("manuscript.export", pdf, { requestId: "pdf" })).hashes["manuscript.pdf"]);
  compiled.length = 0;

  await ipc.call("host.projects.close", {}, { projectId: peer.projectId });
  const { issues } = await ws.call("manuscript.validate", doc);
  assert.deepEqual(
    issues.map((i: { code: string }) => i.code),
    ["MISSING_SOURCE"],
  );
  const unresolved = ["CANDIDATE_INELIGIBLE", "Unresolved issues"];
  assert.deepEqual(await ws.refused("tex.compile", doc), unresolved);
  assert.deepEqual(
    await ipc.refused("manuscript.export", { ...pdf, dest: path.join(base, "more") }, { requestId: "more" }),
    unresolved,
  );
  assert.deepEqual(compiled, []);
});

/** A running `method` for the manuscript `m`. `work` is what the engine does; it gets the end of `finish()` as a promise. */
async function heldRun(host: Host, method: string, work: (signal: AbortSignal, finish: Promise<void>) => unknown) {
  const { doc } = await cited(host);
  const dest = path.join(host.base, "paper");
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  engine.work = () => {
    started.resolve();
    return work(compiled.at(-1)!.signal, finish.promise);
  };
  const params = method === "tex.compile" ? doc : { ...doc, dest, includePdf: true };
  const run = host.ipc.call(method, params, { requestId: "export" });
  // Kept for later, so that a failure before the end of the test is not an unhandled rejection.
  run.catch(() => {});
  await Promise.race([started.promise, run]);
  return { run, dest, finish: finish.resolve };
}

const aborted = (signal: AbortSignal) =>
  new Promise<void>(resolve => signal.addEventListener("abort", () => resolve()));
const publications = (project: Project) => project.events.filter(e => e.type === "PublicationExported").length;

for (const method of ["tex.compile", "manuscript.export"]) {
  test(`${method}: its project stays open and the host does not stop until TeX has ended`, async t => {
    t.after(() => ((engine.work = () => {}), (compiled.length = 0)));
    const host = await dataHost(t);
    const { ipc, ws, project } = host;
    const { run, dest, finish } = await heldRun(host, method, (_, finished) => finished);
    for (const { name, refused } of [ipc, ws]) {
      assert.equal((await refused("host.projects.close"))[0], "ATTEMPT_ACTIVE", name);
      assert.equal((await refused("host.shutdown"))[0], "ATTEMPT_ACTIVE", name);
    }
    assert.equal(compiled.at(-1)!.signal.aborted, false);
    finish();
    await run;
    const exported = method === "manuscript.export";
    assert.equal(fs.existsSync(dest), exported);
    assert.equal(publications(project), exported ? 1 : 0);

    // A run that fails does not hold the project either.
    engine.work = () => Promise.reject(new Error("TeX failed"));
    const doc = await ipc.call("manuscript.document.get", { manuscriptId: "m" });
    const params = { manuscriptId: "m", expectedRevision: doc.revision, baseDigest: doc.baseDigest };
    assert.deepEqual(await ipc.refused("tex.compile", params), ["SERVICE_ERROR", "TeX failed"]);
    assert.deepEqual(await ipc.call("host.projects.close"), { closed: project.projectId });
  });
}

test("a cancel that comes when TeX has already ended still leaves no folder", async t => {
  t.after(() => ((engine.work = () => {}), (compiled.length = 0)));
  const host = await dataHost(t);
  const { run, dest } = await heldRun(host, "manuscript.export", aborted);
  assert.deepEqual(await host.ws.call("tex.cancel"), { cancelled: true });
  await assert.rejects(run, /TeX cancelled/);
  assert.equal(fs.existsSync(dest), false);
  assert.equal(publications(host.project), 0);
});

const ends = {
  "fails at the cancel": (signal: AbortSignal) =>
    aborted(signal).then(() => Promise.reject(new Error("TeX cancelled"))),
  "has just ended": aborted,
  "takes a moment to end": (signal: AbortSignal) => aborted(signal).then(() => pause(300)),
  "does not end": () => new Promise(() => {}),
};
for (const [how, work] of Object.entries(ends)) {
  test(`close() cancels a TeX run that ${how}, and nothing is exported`, { timeout: 20_000 }, async t => {
    t.after(() => ((engine.work = () => {}), (compiled.length = 0)));
    const host = await dataHost(t);
    const { server, project } = host;
    const { dest } = await heldRun(host, "manuscript.export", work);
    let ended = false;
    void server["projects"].get(project.projectId)!.texRun!.ended.then(() => (ended = true));
    const started = performance.now();
    await server.close();
    const elapsed = performance.now() - started;
    assert.equal(compiled.at(-1)!.signal.aborted, true);
    const stuck = how === "does not end";
    assert.equal(ended, !stuck, "close() waits for the end, but not for ever");
    assert.ok(stuck ? elapsed > 4900 && elapsed < 9500 : elapsed < 4000, `close() took ${Math.round(elapsed)} ms`);
    await pause(100);
    assert.equal(fs.existsSync(dest), false);
    assert.equal(publications(project), 0);
  });
}

test("a TeX run that starts while its project closes leaves no folder, also if the project is open again", async t => {
  t.after(() => ((engine.work = () => {}), (compiled.length = 0)));
  for (const reopen of [false, true]) {
    compiled.length = 0;
    const host = await dataHost(t);
    const { ipc, server, project, root } = host;
    const { doc } = await cited(host);
    const dest = path.join(host.base, "paper");
    // Closing the agents can take seconds.
    const agents = Promise.withResolvers<void>();
    const { harness } = server.openProject(root);
    const closeAll = harness.closeAll.bind(harness);
    harness.closeAll = () => agents.promise.then(closeAll);
    const closing = server.closeProject(project.projectId);
    try {
      const refused = await ipc.refused(
        "manuscript.export",
        { ...doc, dest, mode: "draft", includePdf: true },
        { requestId: `close-${String(reopen)}` },
      );
      assert.equal(refused[0], "PROJECT_NOT_OPEN");
      assert.equal(compiled.length, 0);
      assert.equal(fs.existsSync(dest), false);
    } finally {
      agents.resolve();
    }
    await closing;
    if (reopen) await ipc.call("host.projects.open", { root });
    assert.equal(fs.existsSync(dest), false);
  }
});
