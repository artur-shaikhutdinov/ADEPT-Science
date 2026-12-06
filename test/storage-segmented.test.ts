import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonical, digest } from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

test("segmented NDJSON journal rotates cleanly, rebuilds SQLite graph tables, and detects torn trailing lines", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v04-seg-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));

  // Force rotation every 3 events to exercise multi-segment replay.
  let p = new Project(root, undefined, undefined, { segmentMaxEvents: 3 });
  let firstTarget = "";
  try {
    for (let i = 1; i <= 7; i++) {
      const h = p.json({ step: i });
      if (i === 1) firstTarget = h;
      p.commit({ requestId: `t-${i}`, type: "TargetChanged", data: { target: h } });
    }
    const segs = fs.readdirSync(path.join(root, ".adept", "events")).sort();
    assert.deepEqual(segs, ["seg-000001.ndjson", "seg-000002.ndjson", "seg-000003.ndjson"]);
    // Verify sharded CAS path was written.
    const shardedPath = path.join(root, ".adept", "objects", "sha256", firstTarget.slice(0, 2), firstTarget);
    assert.equal(fs.existsSync(shardedPath), true);
  } finally {
    p.close();
  }

  // Warm reopen: incremental mode with 0 newly indexed events, graph tables present in SQLite.
  p = new Project(root, undefined, undefined, { segmentMaxEvents: 3 });
  try {
    assert.equal(p.lastOpenMode, "incremental");
    assert.equal(p.replayedIntoIndex, 0);
    assert.equal(p.events.length, 7);
    assert.equal(p.verify().ok, true);
  } finally {
    p.close();
  }

  // Delete index.sqlite -> clean rebuild restores timeline + graph_nodes + bindings.
  fs.unlinkSync(path.join(root, ".adept", "index.sqlite"));
  p = new Project(root, undefined, undefined, { segmentMaxEvents: 3 });
  try {
    assert.equal(p.lastOpenMode, "rebuilt");
    assert.equal(p.replayedIntoIndex, 7);
    assert.equal(p.graphSnapshot().bindings.length, 1);
  } finally {
    p.close();
  }

  // Verify SQLite graph tables exist and are populated.
  const db = new DatabaseSync(path.join(root, ".adept", "index.sqlite"));
  try {
    const nodeCount = (db.prepare("SELECT COUNT(*) AS n FROM graph_nodes").get() as any).n;
    const bindCount = (db.prepare("SELECT COUNT(*) AS n FROM bindings").get() as any).n;
    assert.ok(nodeCount >= 2);
    assert.equal(bindCount, 1);
  } finally {
    db.close();
  }

  // Simulate torn trailing line (crash mid-write without newline) -> rejected with CORRUPT_STORE.
  fs.appendFileSync(path.join(root, ".adept", "events", "seg-000003.ndjson"), '{"seq":8,"torn":');
  assert.throws(
    () => new Project(root),
    (e: any) => e.failure?.code === "CORRUPT_STORE" && /torn trailing journal line/i.test(e.message),
  );
});

test("storage transparently reads legacy P0/V-01 per-file events and flat CAS objects then appends to segments", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v04-legacy-read-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));

  const adeptDir = path.join(root, ".adept");
  fs.mkdirSync(path.join(adeptDir, "events"), { recursive: true });
  fs.mkdirSync(path.join(adeptDir, "objects", "sha256"), { recursive: true });

  const projectId = "11111111-2222-3333-4444-555555555555";
  fs.writeFileSync(path.join(adeptDir, "project.json"), JSON.stringify({ schema: 1, projectId }));

  // Write legacy flat CAS object + legacy 000000000001.json event.
  const targetBuf = Buffer.from(canonical({ k: 4 }));
  const targetHash = digest(targetBuf);
  fs.writeFileSync(path.join(adeptDir, "objects", "sha256", targetHash), targetBuf);
  const data = { target: targetHash };
  const fingerprint = digest(canonical({ type: "TargetChanged", data }));
  const legacyEvt = { schema: 1, seq: 1, type: "TargetChanged", data, requestId: "leg-1", fingerprint };
  fs.writeFileSync(path.join(adeptDir, "events", "000000000001.json"), JSON.stringify(legacyEvt));

  const p = new Project(root);
  try {
    assert.equal(p.events.length, 1);
    assert.equal(p.target, targetHash);
    // Append new event -> written into seg-000001.ndjson!
    const nextHash = p.json({ k: 9 });
    p.commit({ requestId: "new-2", type: "TargetChanged", data: { target: nextHash } });
    assert.equal(fs.existsSync(path.join(adeptDir, "events", "seg-000001.ndjson")), true);
    assert.equal(p.verify().ok, true);
  } finally {
    p.close();
  }

  const p2 = new Project(root);
  try {
    assert.equal(p2.events.length, 2);
    assert.equal(p2.lastOpenMode, "incremental");
  } finally {
    p2.close();
  }
});
