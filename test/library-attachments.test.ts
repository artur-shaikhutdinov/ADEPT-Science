import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project } from "../packages/storage/src/index.ts";
import { paperRpc } from "../apps/server/src/paper.ts";
import { moveSnapshot, cas } from "../apps/server/src/data.ts";
import { attachmentRpc, importPdf } from "../apps/server/src/libraryFiles.ts";
test("Library PDF is pinned, deduplicated, checked and portable", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paper-pdf-"));
  const project = new Project(path.join(root, "source"));
  t.after(() => {
    project.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  });
  const args = { citationId: "foo", expectedRevision: 1 };
  paperRpc(
    project,
    "citation.create",
    {
      citationId: "foo",
      expectedRevision: 0,
      source: { title: "Sample", citeKey: "ref" },
    },
    "cite",
  );
  async function* bytes(valid = true) {
    yield Buffer.from(valid ? "%PDF-1.7\n" : "not PDF");
    yield Buffer.alloc(1024 * 1024);
    yield Buffer.from("\n%%EOF");
  }
  await assert.rejects(
    importPdf(project, bytes(false), args, "invalid"),
    /Invalid PDF/,
  );
  const pdf = await importPdf(project, bytes(), args, "upload");
  const again = await importPdf(project, bytes(), args, "retry");
  assert.deepEqual(again, pdf);
  assert.equal(
    project.events.filter((e) => e.type === "LibraryAttachmentRegistered")
      .length,
    1,
  );
  assert.equal(
    (await attachmentRpc(project, "library.attachment.open", pdf)).next,
    1048576,
  );
  const snapshot = path.join(root, "snapshot");
  await moveSnapshot(project.dir, snapshot, project);
  await moveSnapshot(snapshot, snapshot + "-restored");
  const copy = new Project(snapshot + "-restored");
  try {
    copy.verify();
    assert.ok(
      (await attachmentRpc(copy, "library.attachment.verify", pdf)).verified,
    );
    fs.appendFileSync(cas(copy, pdf.pdfDigest), "!");
    await assert.rejects(
      attachmentRpc(copy, "library.attachment.verify", pdf),
      /digest mismatch/,
    );
    assert.throws(() => copy.verify());
  } finally {
    copy.close();
  }
});
