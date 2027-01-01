import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Project } from "../packages/storage/src/index.ts";
import { digest, editNotebook, notebookChunk } from "../packages/contracts/src/index.ts";
import { history, save, upload, read } from "../apps/server/src/notebooks.ts";
import { rpcHost } from "./rpc-fixture.ts";

const file = Buffer.from(
  JSON.stringify({
    nbformat: 4,
    nbformat_minor: 4,
    metadata: { custom: "x".repeat(notebookChunk), kernelspec: { name: "never-execute" } },
    cells: [
      {
        cell_type: "code",
        source: ["a=1\n", "a"],
        metadata: { trusted: true },
        execution_count: 4,
        outputs: [{ output_type: "display_data", metadata: {}, data: { "vendor/type": [42] } }],
      },
      { cell_type: "markdown", metadata: {}, source: "text", attachments: { "file.png": { "image/png": "aGVsbG8=" } } },
    ],
  }),
);

test("preserve notebook bytes and vendor data, invalidate changed code outputs", () => {
  assert.deepEqual(Buffer.from(editNotebook(file, new Map([[0, "a=1\na"]]), [])), file);
  const original = JSON.parse(file.toString());
  const changed = JSON.parse(
    Buffer.from(editNotebook(file, new Map([[0, "a=2"]]), [{ kind: "raw", id: "raw", source: "new" }])).toString(),
  );
  assert.deepEqual(changed.cells[0].outputs, []);
  assert.equal(changed.cells[0].execution_count, null);
  assert.equal(changed.cells[0].metadata.trusted, undefined);
  assert.deepEqual(changed.metadata, original.metadata);
  assert.deepEqual(changed.cells[1], original.cells[1]);
  assert.equal(changed.cells[2].source, "new");
});
test("notebook CAS revisions reject stale edits and survive reload and archive transfer", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-books-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const src = path.join(root, "src");
  const p = new Project(src);
  const archive = path.join(root, "archive");
  const args = {
    name: "пример.ipynb",
    notebookId: randomUUID(),
    previous: null,
    digest: digest(file),
    size: file.length,
  };
  const send = (id: string) => {
    for (let i = 0; i < file.length; i += notebookChunk)
      upload(p, id, i, file.subarray(i, i + notebookChunk).toString("base64"));
  };
  try {
    send("a");
    assert.throws(() => save(p, "a", "bad", { ...args, digest: "0".repeat(64) }));
    assert.deepEqual(history(p), []);
    send("b");
    const first = save(p, "b", "one", args);
    assert.deepEqual(save(p, "b", "one", args), first);
    send("c");
    assert.throws(() => save(p, "c", "two", args), /changed/);
    send("d");
    assert.equal(save(p, "d", "three", { ...args, name: "changed.ipynb", previous: first.eventId }).revision, 2);
    p.archive(archive);
  } finally {
    p.close();
  }
  const dest = path.join(root, "copy");
  Project.restore(archive, dest);
  for (const folder of [src, dest]) {
    const project = new Project(folder);
    try {
      assert.ok(project.verify().ok);
      const versions = history(project);
      assert.deepEqual(
        versions.map(v => v.revision),
        [2, 1],
      );
      const get = (offset: number) => Buffer.from(read(project, versions[1].eventId, offset), "base64");
      assert.deepEqual(Buffer.concat([get(0), get(notebookChunk)]), file);
    } finally {
      project.close();
    }
  }
});
test("notebook transfer RPC validates order and never reads arbitrary CAS digests", async t => {
  const { send, projectId } = await rpcHost(t, () => undefined);
  const base = { projectId, uploadId: randomUUID() };
  await assert.rejects(send("notebook.read", { projectId, eventId: randomUUID(), offset: 0 }));
  await assert.rejects(send("notebook.upload", { ...base, offset: 1, base64: "AQ==" }));
  for (let i = 0; i < file.length; i += notebookChunk)
    await send("notebook.upload", {
      ...base,
      offset: i,
      base64: file.subarray(i, i + notebookChunk).toString("base64"),
    });
  const item = await send("notebook.save", {
    ...base,
    name: "sample.ipynb",
    previous: null,
    notebookId: randomUUID(),
    requestId: randomUUID(),
    digest: digest(file),
    size: file.length,
  });
  assert.deepEqual(await send("notebook.history", { projectId }), [item]);
  assert.equal(
    await send("notebook.read", { projectId, eventId: item.eventId, offset: notebookChunk }),
    file.subarray(notebookChunk).toString("base64"),
  );
});
