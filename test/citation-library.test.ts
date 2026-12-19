import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project } from "../packages/storage/src/index.ts";
import { paperRpc } from "../apps/server/src/paper.ts";
test("BibTeX, stable source ID, explicit reading and citation update", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-bib-"));
  const p = new Project(dir);
  t.after(() => {
    p.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let seq = 0;
  const call = (m: string, params: object) =>
    paperRpc(p, m, params, "bib-" + ++seq);
  const [source] = call("citation.import.preview", {
    text: "@article{key,title={Model {ABC}},author={Smith, John},year={2000},doi={10.0000/example}}",
  });
  assert.equal(source.citeKey, "key");
  assert.equal(source.original,"@article{key,title={Model {ABC}},author={Smith, John},year={2000},doi={10.0000/example}}");
  assert.throws(()=>call("citation.import.preview",{text:source.original+"\n"+source.original}),/Duplicate BibTeX key/);
  const citationId = "stable-id";
  call("citation.create", { source, citationId, expectedRevision: 0 });
  assert.throws(() =>
    call("citation.create", {
      source: { ...source, citeKey: "key2" },
      citationId: "duplicate",
      expectedRevision: 0,
    }),
  );
  const id = { manuscriptId: "test" };
  call("manuscript.document.create", {
    ...id,
    document: { title: "Test", text: "[@key, §5]" },
    expectedRevision: 0,
  });
  const get = () => call("manuscript.validate", id);
  assert.equal(get().issues[0].code, "UNREAD_SOURCE");
  call("citation.confirmReading", {
    citationId,
    expectedRevision: 1,
    locator: "§5",
  });
  const old = get();
  assert.equal(old.issues[0].code, "CITATION_CONFLICT");
  call("manuscript.citation.refresh", {
    ...id,
    at: 0,
    expectedRevision: old.revision,
    baseDigest: old.baseDigest,
  });
  assert.equal(get().allowed, true);
  p.verify();
});
