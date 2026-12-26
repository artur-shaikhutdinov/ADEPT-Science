import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Project } from "../packages/storage/src/index.ts";
import { paperRpc } from "../apps/server/src/paper.ts";
import { scan } from "../packages/contracts/src/paper.ts";

test("Numerical claims require confirmation at an exact, current locator and retain the author's decision [US-021][US-072]", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-claims-"));
  let project = new Project(root);
  t.after(() => {
    project.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const manuscriptId = "claims";
  const source = {
    title: "Synthetic measurements",
    citeKey: "sample",
    doi: "10.0000/example",
  };
  const text = "Observed −4,15e−3% [@sample, p. 12].";
  const at = text.indexOf("−"),
    citationAt = text.indexOf("[");
  const read = () => paperRpc(project, "manuscript.document.get", { manuscriptId });
  let id = 0;
  const call = (method: string, p: Record<string, unknown>) => paperRpc(project, method, p, "claims-" + ++id);
  const change = (method: string, p: Record<string, unknown>) => {
    const doc = read();
    return call("manuscript." + method, {
      manuscriptId,
      expectedRevision: doc.revision,
      baseDigest: doc.baseDigest,
      ...p,
    });
  };
  call("citation.create", { citationId: "s", expectedRevision: 0, source });
  call("manuscript.document.create", {
    manuscriptId,
    expectedRevision: 0,
    document: { title: "Study", text },
  });
  const link = { role: "citation", at, citationAt };
  assert.throws(() => change("classify", link), /Confirm reading/);
  call("citation.confirmReading", {
    citationId: "s",
    expectedRevision: 1,
    locator: "p. 11",
  });
  change("citation.refresh", { at: citationAt });
  assert.throws(() => change("classify", link), /Confirm reading/);
  call("citation.confirmReading", {
    citationId: "s",
    expectedRevision: 2,
    locator: "p. 12",
  });
  change("citation.refresh", { at: citationAt });
  assert.throws(() => change("classify", { ...link, citationAt: 1 }), /Confirm reading/);
  change("classify", link);
  const confirmed = read();
  assert.ok(confirmed.allowed);
  const basis = confirmed.exceptions[confirmed.resolved[0].signature];
  assert.equal(basis.source.digest, confirmed.sources.sample);
  assert.equal(basis.actor, os.userInfo().username);
  project.close();
  project = new Project(root);
  assert.deepEqual(read(), confirmed);
  change("revision.save", {
    document: { title: "Study", text: text.replace("15", "16") },
  });
  assert.equal(read().issues[0].code, "UNBOUND_NUMBER");
  change("classify", link);
  call("citation.update", {
    citationId: "s",
    expectedRevision: 3,
    source: { ...source, title: "Revised" },
  });
  assert.deepEqual(
    read().issues.map((x: any) => x.code),
    ["UNBOUND_NUMBER", "CITATION_CONFLICT"],
  );
  assert.throws(() => change("export.source", { format: "md", mode: "final" }), /Unresolved/);
  project.verify();
});

test("Number scan distinguishes formulas, citations, ranges and literal code", () => {
  const values = scan(
    "−3,4e−2% ± .05; [1–2] $x=1.5$ [@a, §5] " + String.fromCharCode(96) + "12" + String.fromCharCode(96),
  );
  assert.deepEqual(
    values.filter(x => x.type === "number").map(x => x.raw),
    ["−3,4e−2%", ".05", "1", "2", "1.5"],
  );
});

test("Display math labels resolve in document order and fail closed on duplicate or broken references", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-equations-"));
  const project = new Project(root);
  t.after(() => {
    project.close();
    fs.rmSync(root, { force: true, recursive: true });
  });
  function create(manuscriptId: string, text: string) {
    paperRpc(
      project,
      "manuscript.document.create",
      { manuscriptId, expectedRevision: 0, document: { title: "Equations", text, language: "en" } },
      manuscriptId,
    );
    return paperRpc(project, "manuscript.validate", { manuscriptId });
  }
  const first = "$$a=b {{equation:a}}$$",
    second = "$$\nx=y {{equation:b}}\n$$";
  const body = "See {{eqref:b}} and {{eqref:a}}.\n\n" + first + "\n\n" + second + "\n\n" + "`{{equation:a}}`";
  const doc = create("valid", body);
  assert.deepEqual(doc.issues, []);
  assert.match(doc.rendered, /See \(2\) and \(1\)/);
  const tex = paperRpc(project, "manuscript.export.source", {
    manuscriptId: "valid",
    expectedRevision: 1,
    baseDigest: doc.baseDigest,
    mode: "final",
    format: "tex",
  });
  assert.match(tex.content, /\\tag\{2\}/);
  for (const [id, source] of Object.entries({
    duplicate: first + "\n\n" + first,
    missing: "{{eqref:x}}",
    inline: "$x {{equation:a}}$",
    orphan: "{{equation:a}}",
    ref: "{{ref:missing}}",
  })) {
    const invalid = create(id, source);
    assert.equal(invalid.allowed, false);
    assert.equal(invalid.issues[0].code, "BROKEN_REFERENCE");
  }
});
