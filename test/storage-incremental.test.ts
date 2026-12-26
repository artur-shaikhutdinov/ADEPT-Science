import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project } from "../packages/storage/src/index.ts";

test("storage opens incrementally on warm SQLite index, rebuilds when missing, and verify catches CAS bit-rot [US-122]", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT V02 индекс "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));

  const p1 = new Project(root);
  let targetHash = "";
  try {
    assert.equal(p1.lastOpenMode, "rebuilt");
    targetHash = p1.json({ k: 4 });
    p1.commit({ requestId: "t1", type: "TargetChanged", data: { target: targetHash } });
    const src = p1.put(Buffer.from("print('hi')\n"));
    const env = p1.json({ python: "3.14" });
    p1.commit({
      requestId: "r1",
      type: "RunRequested",
      data: { attempt: "A1", target: targetHash, source: src, environment: env },
    });
  } finally {
    p1.close();
  }

  // Warm reopen: index matches head, zero events replayed into SQLite.
  const p2 = new Project(root);
  try {
    assert.equal(p2.lastOpenMode, "incremental");
    assert.equal(p2.replayedIntoIndex, 0);
    assert.equal(p2.events.length, 2);
    const v = p2.verify();
    assert.equal(v.ok, true);
    assert.equal(v.objectsVerified, 3);
  } finally {
    p2.close();
  }

  // Simulate lagging projection: delete index.sqlite -> clean rebuild.
  fs.unlinkSync(path.join(root, ".adept", "index.sqlite"));
  const p3 = new Project(root);
  try {
    assert.equal(p3.lastOpenMode, "rebuilt");
    assert.equal(p3.replayedIntoIndex, 2);
  } finally {
    p3.close();
  }

  // Simulate CAS bit-rot on an already-projected sharded object -> verify() detects corruption.
  const objPath = path.join(root, ".adept", "objects", "sha256", targetHash.slice(0, 2), targetHash);
  fs.writeFileSync(objPath, Buffer.from("CORRUPTED_BYTES"));
  const p4 = new Project(root);
  try {
    assert.equal(p4.lastOpenMode, "incremental");
    assert.throws(() => p4.verify(), /Corrupt local object/);
  } finally {
    p4.close();
  }
});
