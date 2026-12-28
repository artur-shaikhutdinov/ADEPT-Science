import { digest } from "../packages/contracts/src/index.ts";
import { verifyPublication } from "../apps/server/src/publication.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Project } from "../packages/storage/src/index.ts";
import { runOscillatorWorkflow } from "../packages/science/src/worker.ts";
import { researchRpc } from "../apps/server/src/manuscript.ts";
import { paperInbox } from "../apps/server/src/paperInbox.ts";
import { paperRpc, snapshotEvidence, refreshComparisonSide } from "../apps/server/src/paper.ts";
test("E: two linked results remain frozen until an atomic author decision, export and replay [US-088]", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-paper-"));
  let p = new Project(path.join(dir, "project"));
  t.after(() => {
    p.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  let seq = 0;
  const id = { manuscriptId: "doc" };
  const read = () => paperRpc(p, "manuscript.document.get", id);
  const run = (method: string, args = {}) => {
    const { revision, baseDigest } = read();
    return paperRpc(
      p,
      "manuscript." + method,
      { ...id, expectedRevision: revision, baseDigest, ...args },
      "cmd" + ++seq,
    );
  };
  const accept = (attempt: string) =>
    p.commit({
      type: "Accepted",
      requestId: "approve-" + attempt,
      data: { attempt, expectedTarget: p.target, expectedAccepted: p.accepted },
    });
  await runOscillatorWorkflow(p, { attemptId: "R1", stiffnessNm: 4 });
  accept("R1");
  paperRpc(
    p,
    "manuscript.document.create",
    {
      ...id,
      document: { title: "Test", text: "Period " },
      expectedRevision: 0,
    },
    "create",
  );
  const originalSide = snapshotEvidence(p, { attemptId: "R1", artifactId: "period" }).binding;
  assert.equal(refreshComparisonSide(p, originalSide).state, "current");
  const keys = ["period", "trajectory"];
  for (const key of keys) run("bind", { binding: { key, attemptId: "R1", artifactId: key } });
  const tasks = () =>
    paperInbox(p)
      .filter(i => i.targetObjectId === "doc")
      .map(i => [i.payload.group, i.payload.count]);
  assert.deepEqual(tasks(), []);
  assert.equal(read().allowed, true);
  assert.match(read().rendered, /3\.14159/);
  await runOscillatorWorkflow(p, { attemptId: "R2", stiffnessNm: 9 });
  assert.equal(refreshComparisonSide(p, originalSide).ref, undefined);
  assert.deepEqual(tasks(), [["stale", 2]]);
  assert.equal(read().allowed, false);
  assert.throws(() => run("export", { dest: path.join(dir, "final") }));
  assert.match(run("export.source", { format: "tex", mode: "draft" }).content, /DRAFT/);
  assert.throws(() => run("export.source", { format: "tex", mode: "final" }));
  accept("R2");
  assert.equal(refreshComparisonSide(p, originalSide).ref?.attemptId, "R2");
  assert.equal(originalSide.attemptId, "R1");
  assert.deepEqual(tasks(), [["replacement", 2]]);
  run("proposeUpdate", { keys });
  assert.deepEqual(tasks(), [["proposal", 2]]);
  assert.match(read().rendered, /3\.14159/);
  const offered = read();
  run("keepPrevious", { key: "period" });
  assert.equal(read().proposals.length, 1);
  assert.equal(read().allowed, false);
  assert.throws(() =>
    paperRpc(
      p,
      "manuscript.applyChangeSet",
      {
        ...id,
        expectedRevision: offered.revision,
        baseDigest: offered.baseDigest,
        keys,
      },
      "lost-race",
    ),
  );
  run("proposeUpdate", { key: "period" });
  run("document.duplicate", {
    newId: "historic",
    title: "Historical comparison",
  });
  const historical = () => paperRpc(p, "manuscript.document.get", { manuscriptId: "historic" });
  const old = historical();
  paperRpc(
    p,
    "manuscript.markHistorical",
    {
      manuscriptId: "historic",
      keys,
      expectedRevision: old.revision,
      baseDigest: old.baseDigest,
      reason: "Compare runs at original stiffness",
    },
    "historic",
  );
  assert.equal(historical().allowed, true);
  assert.match(historical().rendered, /historical R1/);
  assert.throws(() => run("applyChangeSet", { keys: ["period", "bad"] }));
  assert.equal(read().proposals.length, 2);
  run("applyChangeSet", { keys });
  assert.deepEqual(tasks(), []);
  assert.match(read().rendered, /2\.094/);
  assert(read().allowed);
  run("export", { dest: path.join(dir, "final") });
  assert.match(fs.readFileSync(path.join(dir, "final", "manuscript.md"), "utf8"), /asset-\w+\.svg/);
  const snapshot = paperRpc(p, "publication.list", {})[0];
  assert.ok(verifyPublication(path.join(dir, "final"), snapshot.hashes).verified);
  fs.appendFileSync(path.join(dir, "final", "manuscript.md"), "!");
  assert.throws(() => verifyPublication(path.join(dir, "final")), /Digest mismatch/);
  const withPdf = {
    ...id,
    expectedRevision: read().revision,
    baseDigest: read().baseDigest,
    mode: "final",
    includePdf: true,
    dest: path.join(dir, "with-pdf"),
  };
  const source = run("export.source", { mode: "final", format: "tex" });
  const bytes = Buffer.from("%PDF-1.7\nfixture");
  const compiled = {
    bytes,
    hash: digest(bytes),
    sourceDigest: source.sha256,
    kit: { engineHash: digest("engine"), bundleHash: digest("bundle"), files: 1 },
  };
  assert.throws(() => run("export", { ...withPdf, compiled }), /compiled by the host/);
  assert.throws(() =>
    paperRpc(p, "manuscript.export", withPdf, "mismatch", {
      ...compiled,
      sourceDigest: digest("different source"),
    }),
  );
  assert(!fs.existsSync(withPdf.dest));
  const receipt = paperRpc(p, "manuscript.export", withPdf, "with-pdf", compiled);
  assert.equal(verifyPublication(withPdf.dest, receipt.hashes).hashes["manuscript.pdf"], compiled.hash);
  assert.deepEqual(paperRpc(p, "manuscript.export", withPdf, "with-pdf"), receipt);
  fs.appendFileSync(path.join(withPdf.dest, "manuscript.pdf"), "!");
  assert.throws(() => verifyPublication(withPdf.dest), /Digest mismatch/);
  const historicSnapshot = historical();
  const last = read();
  p.close();
  p = new Project(path.join(dir, "project"));
  assert.deepEqual(read(), last);
  assert.deepEqual(historical(), historicSnapshot);
  run("revision.restore", { revision: offered.revision });
  const pending = read();
  const changed = p.json({ stiffnessNm: 16 });
  p.commit({
    type: "TargetChanged",
    requestId: "third-target",
    data: { target: changed },
  });
  assert.throws(() => run("applyChangeSet", { keys }));
  assert.equal(read().baseDigest, pending.baseDigest);
  assert.deepEqual(historical(), historicSnapshot);
  p.verify();
});

test("Manuscript inbox isolates unreadable revisions and removes archived tasks", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-paper-inbox-"));
  const p = new Project(dir);
  t.after(() => {
    p.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  for (const manuscriptId of ["alpha", "beta"]) {
    paperRpc(
      p,
      "manuscript.document.create",
      {
        manuscriptId,
        expectedRevision: 0,
        document: { title: manuscriptId, text: "Private 42 and 57." },
      },
      manuscriptId,
    );
  }
  const ref = { manuscriptId: "alpha" };
  const read = () => paperRpc(p, "manuscript.document.get", ref);
  const change = (action: string) => {
    const { baseDigest, revision } = read();
    paperRpc(p, "manuscript.document." + action, { ...ref, baseDigest, expectedRevision: revision }, action);
  };
  const initial = paperInbox(p);
  assert.equal(initial.length, 2);
  assert.equal(initial[0]?.payload.count, 2);
  assert.doesNotMatch(JSON.stringify(initial), /Private/);
  change("archive");
  assert.deepEqual(
    paperInbox(p).map(i => i.targetObjectId),
    ["beta"],
  );
  change("restore");
  const { baseDigest } = read();
  const bytes = p.bytes.bind(p);
  t.mock.method(p, "bytes", (hash: string) => {
    if (hash === baseDigest) throw Error("corrupt");
    return bytes(hash);
  });
  assert.deepEqual(
    paperInbox(p).map(i => i.payload.group),
    ["unavailable", "integrity"],
  );
});

test("Legacy fragments open without writing and migrate atomically with their original IDs", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-paper-legacy-"));
  let p = new Project(dir);
  t.after(() => {
    p.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  await runOscillatorWorkflow(p, { attemptId: "R1", stiffnessNm: 4 });
  p.commit({
    type: "Accepted",
    requestId: "accept",
    data: { attempt: "R1", expectedTarget: p.target, expectedAccepted: p.accepted },
  });
  const bind = (fragmentId: string, artifactId: string) =>
    researchRpc(
      p,
      "manuscript.bind",
      { fragmentId, artifactId, attemptId: "R1", template: "Период {{result}}." },
      fragmentId,
    );
  bind("old-period", "period");
  const n = p.events.length;
  const list = () => paperRpc(p, "manuscript.document.list", {});
  const [{ manuscriptId, revision }] = list();
  const read = () => paperRpc(p, "manuscript.document.get", { manuscriptId });
  const first = read();
  assert.equal(revision, 0);
  assert.equal(first.title, "Импортированная рукопись");
  assert.match(first.rendered, /3\.14159/);
  assert.equal(p.events.length, n);
  bind("old-figure", "trajectory");
  const save = (doc: any) =>
    paperRpc(
      p,
      "manuscript.revision.save",
      {
        manuscriptId,
        expectedRevision: 0,
        baseDigest: doc.baseDigest,
        document: { title: doc.title, language: doc.language, text: doc.text },
      },
      "save",
    );
  assert.throws(() => save(first), /changed/);
  const both = read();
  const before = JSON.stringify(p.events);
  save(both);
  assert.equal(p.events.at(-1)?.type, "ManuscriptCreated");
  assert.equal(JSON.stringify(p.events.slice(0, -1)), before);
  p.close();
  p = new Project(dir);
  assert.equal(list().length, 1);
  const saved = read();
  assert.equal(saved.revision, 1);
  assert.equal(saved.rendered, both.rendered);
  assert.deepEqual(
    saved.importedFragments.map((f: any) => f.fragmentId),
    ["old-period", "old-figure"],
  );
  assert.equal(saved.allowed, true);
  p.verify();
});
