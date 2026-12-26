import { migrate } from "../scripts/migrate-science-v2.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonical, digest } from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

test("segmented NDJSON journal rotates cleanly, rebuilds SQLite graph tables, and detects torn trailing lines [US-084][US-122]", t => {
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

test("offline migration converts legacy P0/V-01 per-file events and flat CAS objects then appends to segments", t => {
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

  migrate(root, "--apply");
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

test("incremental SQLite UPSERT touches O(1) rows and O(Delta) warm open falls back cleanly on corrupt snapshot", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v05-delta-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 }));

  const p1 = new Project(root);
  try {
    const h = p1.json({ val: 1 });
    for (let i = 1; i <= 150; i++) {
      p1.commit({
        requestId: `inc-${i}`,
        type: "GraphNodeUpserted",
        data: { id: `claim:n-${i}`, kind: "claim", label: `Claim ${i}`, digest: h },
      });
    }
    // Single commit must only upsert O(1) rows, not all 150+ nodes!
    assert.ok(p1.lastSyncRowsWritten <= 3, `Expected O(1) rows written, got ${p1.lastSyncRowsWritten}`);
  } finally {
    p1.close();
  }

  // Warm open must use snapshot-delta with 0 replayed events.
  const p2 = new Project(root);
  try {
    assert.equal(p2.lastOpenMode, "incremental");
    assert.equal(p2.warmStartMethod, "snapshot-delta");
    assert.equal(p2.replayedIntoIndex, 0);
    assert.equal(p2.events.length, 150);
  } finally {
    p2.close();
  }

  // Corrupt snapshot-head.json -> must fall back cleanly to full replay with identical graph!
  fs.writeFileSync(path.join(root, ".adept", "snapshot-head.json"), "{corrupt-json");
  const p3 = new Project(root);
  try {
    assert.equal(p3.warmStartMethod, "full-replay");
    assert.equal(p3.events.length, 150);
    assert.equal(p3.graphSnapshot().nodes.filter(n => n.kind === "claim").length, 150);
  } finally {
    p3.close();
  }
});

test("R1 (#61): dataset and library events without a nested data object commit and replay", t => {
  // epistemicNodeRecordSchema defaults `data` to {}, so these events are valid without it.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-r1-nodata-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const p1 = new Project(root);
  try {
    const h = p1.json({ rows: 1 });
    p1.commit({
      requestId: "ds-1",
      type: "DatasetRegistered",
      data: { nodeId: "dataset:no-data", kind: "dataset", label: "No data", digest: h },
    });
    p1.commit({
      requestId: "lib-1",
      type: "LibraryAttachmentRegistered",
      data: { nodeId: "paper:material:no-data", kind: "evidence", label: "No data", digest: h },
    });
    assert.ok(p1.reachableHashes().has(h));
  } finally {
    p1.close();
  }
  fs.rmSync(path.join(root, ".adept", "snapshot-head.json"));
  const p2 = new Project(root);
  try {
    assert.equal(p2.warmStartMethod, "full-replay");
    assert.equal(p2.events.length, 2);
    assert.ok(p2.graphSnapshot().nodes.some(n => n.id === "dataset:no-data"));
  } finally {
    p2.close();
  }
});

test("R1 (#61): a checkpoint from an older build opens warm; a checkpoint of the wrong shape falls back to full replay", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-r1-snap-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const snapshotPath = path.join(root, ".adept", "snapshot-head.json");
  let expected = "";
  const p1 = new Project(root);
  try {
    const h = p1.json({ val: 1 });
    for (let i = 1; i <= 3; i++) {
      p1.commit({
        requestId: `snap-${i}`,
        type: "GraphNodeUpserted",
        data: { id: `claim:s-${i}`, kind: "claim", label: `Claim ${i}`, digest: h },
      });
    }
    expected = JSON.stringify(p1.graphSnapshot());
  } finally {
    p1.close();
  }
  const written = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
  const open = (state: unknown) => {
    fs.writeFileSync(snapshotPath, JSON.stringify({ ...written, state }));
    const p = new Project(root);
    try {
      return { method: p.warmStartMethod, graph: JSON.stringify(p.graphSnapshot()), events: p.events.length };
    } finally {
      p.close();
    }
  };

  // Fields that older builds did not write (V-06.1 and later) are optional.
  const { resultMeta, staleReasons, reproducibilityVerifications, plans, ...old } = written.state;
  assert.ok(resultMeta && staleReasons && reproducibilityVerifications && plans);
  assert.deepEqual(open(old), { method: "snapshot-delta", graph: expected, events: 3 });
  assert.deepEqual(open({ ...old, plans: null }), { method: "snapshot-delta", graph: expected, events: 3 });

  // A wrong shape is never taken as state: the journal is replayed and gives the same graph.
  const { nodes, ...noNodes } = written.state;
  assert.ok(Array.isArray(nodes) && nodes.length >= 3);
  for (const bad of [
    null,
    noNodes,
    { ...written.state, nodes: { "claim:s-1": {} } },
    { ...written.state, nodes: [["claim:s-1"]] },
    { ...written.state, nodes: [[1, {}]] },
    { ...written.state, chunks: [["a", {}]] },
    { ...written.state, decisions: [["R1", "Maybe"]] },
    { ...written.state, events: [{ seq: "1" }] },
    { ...written.state, accepted: 1 },
  ]) {
    assert.deepEqual(
      open(bad),
      { method: "full-replay", graph: expected, events: 3 },
      JSON.stringify(bad)?.slice(0, 80),
    );
  }
  // The checkpoint written by the last open is valid again.
  assert.deepEqual(open(written.state), { method: "snapshot-delta", graph: expected, events: 3 });
});
