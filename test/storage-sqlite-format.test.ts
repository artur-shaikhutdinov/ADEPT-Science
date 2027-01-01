import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { ServiceError } from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function tempRoot(t: TestContext, prefix = "adept-sqlite-format-"): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  return root;
}

function readHeader(filePath: string): Buffer {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

function readOnlyIndex(root: string): DatabaseSync {
  return new DatabaseSync(path.join(root, ".adept", "index.sqlite"), { readOnly: true });
}

function plain<T extends Record<string, unknown>>(row: T | undefined): T {
  assert.ok(row !== undefined, "Expected SQLite row");
  return { ...row };
}

function plainRows<T extends Record<string, unknown>>(rows: T[]): T[] {
  return rows.map(r => ({ ...r }));
}

type TableInfoRow = {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
};

type IndexListRow = {
  seq: number;
  name: string;
  unique: number;
  origin: string;
  partial: number;
};

type IndexInfoRow = {
  seqno: number;
  cid: number;
  name: string;
};

function dumpAllTables(db: DatabaseSync) {
  return {
    timeline: db.prepare("SELECT seq, kind, request FROM timeline ORDER BY seq").all(),
    projection: db.prepare("SELECT id, sequence FROM projection ORDER BY id").all(),
    projection_meta: db.prepare("SELECT key, value FROM projection_meta ORDER BY key").all(),
    graph_nodes: db
      .prepare("SELECT id, kind, label, status, freshness, updated_seq, data_json FROM graph_nodes ORDER BY id")
      .all(),
    graph_edges: db
      .prepare("SELECT id, kind, from_node, to_node, created_seq, data_json FROM graph_edges ORDER BY id")
      .all(),
    bindings: db
      .prepare("SELECT binding_id, label, target, accepted, data_json FROM bindings ORDER BY binding_id")
      .all(),
  };
}

function seedEligibleResult(p: Project, attemptId: string, passed = true) {
  const target = p.json({ k: 4, label: "oscillator" });
  p.commit({ requestId: `${attemptId}-target`, type: "TargetChanged", data: { target } });
  const source = p.put(Buffer.from("print('period = 2 * pi')\n", "utf8"));
  const environment = p.json({ python: "3.14", runtime: "test" });
  p.commit({
    requestId: `${attemptId}-run`,
    type: "RunRequested",
    data: { attempt: attemptId, target, source, environment },
  });
  p.finishV2(`${attemptId}-finish`, {
    schema: 2,
    attempt: { attemptId, inputRevision: target, source, environment },
    bindingId: "oscillator.period",
    sourceDigest: source,
    environmentDigest: environment,
    inputDigests: {},
    primaryArtifactId: "T",
    artifacts: [
      {
        artifactSchemaVersion: 2,
        artifactId: "T",
        kind: "quantity",
        label: "T",
        unit: "s",
        value: Math.PI,
        digest: p.put(Buffer.from("<svg/>", "utf8")),
      },
    ],
    execution: {
      engineId: "adept.script.node",
      engineVersion: process.version,
      entrypoint: "solver.mjs",
      sourceDigest: source,
      environmentDigest: environment,
    },
    reproducibility: {
      criterion: "numerical",
      atol: 1e-9,
      rtol: 1e-9,
      conditions: ["deterministic_local"],
      environmentDigest: environment,
      seeds: {},
      knownNondeterminism: [],
    },
    checks: [{ name: "identity", criterion: "|err| < 1e-9", observed: passed ? 0 : 1, passed }],
  });
  return { target, source, environment };
}

test("on-disk .adept layout, 16-byte SQLite magic headers, writer lock, WAL files, PRAGMAs, and 6-table schema", t => {
  const root = tempRoot(t);
  const adeptDir = path.join(root, ".adept");
  const indexPath = path.join(adeptDir, "index.sqlite");
  const writerPath = path.join(adeptDir, "writer.sqlite");

  const p = new Project(root);
  let targetHash = "";
  try {
    // Exclusive lock on writer.sqlite prevents concurrent open.
    assert.throws(() => new Project(root), /locked|busy/i);

    // WAL mode creates -wal and -shm sidecar files while index.sqlite is open.
    assert.equal(fs.existsSync(indexPath + "-wal"), true);
    assert.equal(fs.existsSync(indexPath + "-shm"), true);

    targetHash = p.json({ k: 4 });
    p.commit({ requestId: "t-1", type: "TargetChanged", data: { target: targetHash } });
  } finally {
    p.close();
  }

  // Lock released on close -> second Project can open and close cleanly.
  const pLockCheck = new Project(root);
  try {
    assert.equal(pLockCheck.projectId, p.projectId);
    assert.equal(pLockCheck.events.length, 1);
  } finally {
    pLockCheck.close();
  }

  // Verify project.json, snapshot-head.json, segmented NDJSON, sharded CAS object, and 16-byte SQLite magic headers.
  const projectMeta = JSON.parse(fs.readFileSync(path.join(adeptDir, "project.json"), "utf8")) as {
    schema: number;
    projectId: string;
    journalFormat: string;
  };
  assert.equal(projectMeta.schema, 2);
  assert.match(projectMeta.projectId, UUID_V4_RE);
  assert.equal(projectMeta.projectId, p.projectId);
  assert.equal(projectMeta.journalFormat, "segmented");

  assert.equal(fs.existsSync(writerPath), true);
  const writerHeader = readHeader(writerPath);
  assert.ok(
    writerHeader.length === 0 || writerHeader.equals(SQLITE_MAGIC),
    `Expected writer.sqlite to be empty lock DB or SQLite3 header, got ${writerHeader.toString("hex")}`,
  );
  assert.deepEqual(readHeader(indexPath), SQLITE_MAGIC);

  const snapshotHead = JSON.parse(fs.readFileSync(path.join(adeptDir, "snapshot-head.json"), "utf8")) as Record<
    string,
    unknown
  >;
  // A change here needs another CHECKPOINT_SCHEMA, or a build would open a checkpoint that it does not understand.
  assert.deepEqual(Object.keys(snapshotHead), [
    "schema",
    "projectId",
    "headSeq",
    "headFingerprint",
    "activeSegmentIndex",
    "activeSegmentEvents",
    "activeSegmentBytes",
    "activeSegmentDigest",
    "state",
  ]);
  assert.deepEqual(Object.keys(snapshotHead.state as object), [
    "projectId",
    "target",
    "accepted",
    "events",
    "jobs",
    "results",
    "decisions",
    "reviews",
    "requests",
    "chunks",
    "terminals",
    "sessions",
    "turns",
    "approvals",
    "bindings",
    "nodes",
    "edges",
    "verifications",
    "adversarialReviews",
    "objections",
    "resultMeta",
    "staleReasons",
    "reproducibilityVerifications",
    "plans",
  ]);
  assert.equal(snapshotHead.schema, "v064-skills-worktrees-notebooks-scope");
  assert.equal(snapshotHead.projectId, p.projectId);
  assert.equal(snapshotHead.headSeq, 1);

  assert.equal(fs.existsSync(path.join(adeptDir, "events", "seg-000001.ndjson")), true);
  assert.equal(fs.existsSync(path.join(adeptDir, "objects", "sha256", targetHash.slice(0, 2), targetHash)), true);

  // Inspect PRAGMAs and exact 6-table schema on index.sqlite.
  const db = readOnlyIndex(root);
  try {
    assert.deepEqual(plain(db.prepare("PRAGMA journal_mode").get() as Record<string, unknown>), {
      journal_mode: "wal",
    });
    assert.deepEqual(plain(db.prepare("PRAGMA integrity_check").get() as Record<string, unknown>), {
      integrity_check: "ok",
    });
    assert.deepEqual(plain(db.prepare("PRAGMA encoding").get() as Record<string, unknown>), { encoding: "UTF-8" });

    const tables = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string; sql: string }>;
    assert.deepEqual(
      tables.map(row => row.name),
      ["bindings", "graph_edges", "graph_nodes", "projection", "projection_meta", "timeline"],
    );

    const expectedColumns: Record<string, Array<{ name: string; type: string; notnull: number; pk: number }>> = {
      timeline: [
        { name: "seq", type: "INTEGER", notnull: 0, pk: 1 },
        { name: "kind", type: "TEXT", notnull: 0, pk: 0 },
        { name: "request", type: "TEXT", notnull: 0, pk: 0 },
      ],
      projection: [
        { name: "id", type: "INTEGER", notnull: 0, pk: 1 },
        { name: "sequence", type: "INTEGER", notnull: 1, pk: 0 },
      ],
      projection_meta: [
        { name: "key", type: "TEXT", notnull: 0, pk: 1 },
        { name: "value", type: "TEXT", notnull: 1, pk: 0 },
      ],
      graph_nodes: [
        { name: "id", type: "TEXT", notnull: 0, pk: 1 },
        { name: "kind", type: "TEXT", notnull: 1, pk: 0 },
        { name: "label", type: "TEXT", notnull: 1, pk: 0 },
        { name: "status", type: "TEXT", notnull: 0, pk: 0 },
        { name: "freshness", type: "TEXT", notnull: 0, pk: 0 },
        { name: "updated_seq", type: "INTEGER", notnull: 1, pk: 0 },
        { name: "data_json", type: "TEXT", notnull: 1, pk: 0 },
      ],
      graph_edges: [
        { name: "id", type: "TEXT", notnull: 0, pk: 1 },
        { name: "kind", type: "TEXT", notnull: 1, pk: 0 },
        { name: "from_node", type: "TEXT", notnull: 1, pk: 0 },
        { name: "to_node", type: "TEXT", notnull: 1, pk: 0 },
        { name: "created_seq", type: "INTEGER", notnull: 1, pk: 0 },
        { name: "data_json", type: "TEXT", notnull: 0, pk: 0 },
      ],
      bindings: [
        { name: "binding_id", type: "TEXT", notnull: 0, pk: 1 },
        { name: "label", type: "TEXT", notnull: 1, pk: 0 },
        { name: "target", type: "TEXT", notnull: 1, pk: 0 },
        { name: "accepted", type: "TEXT", notnull: 0, pk: 0 },
        { name: "data_json", type: "TEXT", notnull: 1, pk: 0 },
      ],
    };

    for (const [table, expected] of Object.entries(expectedColumns)) {
      const info = db.prepare(`PRAGMA table_info(${table})`).all() as TableInfoRow[];
      assert.deepEqual(
        info.map(c => ({ name: c.name, type: c.type, notnull: c.notnull, pk: c.pk })),
        expected,
        `Column mismatch for table ${table}`,
      );
    }

    // Verify UNIQUE index on timeline(request) and CHECK(id=1) on projection.
    const timelineIndexes = db.prepare("PRAGMA index_list(timeline)").all() as IndexListRow[];
    const uniqueIdx = timelineIndexes.find(idx => idx.unique === 1);
    assert.ok(uniqueIdx, "Expected UNIQUE index on timeline");
    const uniqueCols = db.prepare(`PRAGMA index_info(${JSON.stringify(uniqueIdx.name)})`).all() as IndexInfoRow[];
    assert.deepEqual(
      uniqueCols.map(c => c.name),
      ["request"],
    );

    const projectionSql = tables.find(row => row.name === "projection")?.sql ?? "";
    assert.match(projectionSql, /CHECK\s*\(\s*id\s*=\s*1\s*\)/i);
  } finally {
    db.close();
  }
});

// SEC-08: the files of the journal, written out here and not taken from the code. If one of these tests fails, projects on
// the computers of the users no longer match: change it only together with the version of the format and a migration.

/** The object `{"k":1}`, and what the journal says when it becomes the target. */
const K1 = "a0da1fce57d0e4f9f0ae4e4cbe040d34dcc046255c6c8d18e97f55aaed0655f0";
const K1_FINGERPRINT = "1495b25cc2dc83197fcd1397c34b66551f33ec8e0f2f313881b337053785f0f8";
const objectPath = (hash: string) => ["objects", "sha256", hash.slice(0, 2), hash].join("/");

test("SEC-08: a closed project has these files and no others, and each line of the journal these fields", t => {
  const root = tempRoot(t);
  const adeptDir = path.join(root, ".adept");
  const p = new Project(root, undefined, undefined, { segmentMaxEvents: 2 });
  const targets = [1, 2, 3].map(k => p.json({ k }));
  targets.forEach((target, i) => p.commit({ requestId: `t-${i + 1}`, type: "TargetChanged", data: { target } }));
  p.close();

  const files = fs
    .readdirSync(adeptDir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.relative(adeptDir, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, "/"));
  assert.deepEqual(
    files.sort(),
    [
      "events/seg-000001.ndjson",
      "events/seg-000002.ndjson",
      "index.sqlite",
      "project.json",
      "snapshot-head.json",
      "writer.sqlite",
      ...targets.map(objectPath),
    ].sort(),
  );
  const { projectId } = p;
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(adeptDir, "project.json"), "utf8")), {
    schema: 2,
    projectId,
    journalFormat: "segmented",
  });
  assert.equal(targets[0], K1);
  assert.equal(fs.readFileSync(path.join(adeptDir, objectPath(K1)), "utf8"), '{"k":1}');

  const segments = [1, 2].map(n => fs.readFileSync(path.join(adeptDir, "events", `seg-00000${n}.ndjson`), "utf8"));
  assert.deepEqual(
    segments.map(text => [text.split("\n").length - 1, text.endsWith("}\n")]),
    [
      [2, true],
      [1, true],
    ],
    "one event on each line, and each line is ended",
  );
  const [first] = segments[0]!.split("\n");
  const { eventId, actor, ts, checksum, ...event } = JSON.parse(first!);
  assert.deepEqual(Object.keys(JSON.parse(first!)), [
    "schema",
    "projectId",
    "eventId",
    "actor",
    "ts",
    "seq",
    "requestId",
    "type",
    "data",
    "fingerprint",
    "checksum",
  ]);
  assert.deepEqual(event, {
    schema: 2,
    projectId,
    seq: 1,
    requestId: "t-1",
    type: "TargetChanged",
    data: { target: K1 },
    fingerprint: K1_FINGERPRINT,
  });
  assert.match(eventId, UUID_V4_RE);
  assert.equal(new Date(ts).toISOString(), ts);
  // The SHA-256 of the line without its checksum, with sorted keys.
  const { data, fingerprint, requestId, schema, seq, type } = event;
  const sorted = { actor, data, eventId, fingerprint, projectId, requestId, schema, seq, ts, type };
  assert.equal(checksum, createHash("sha256").update(JSON.stringify(sorted)).digest("hex"));
});

test("SEC-08: a project that was written in this format is opened, from its journal alone", t => {
  const root = tempRoot(t);
  const projectId = "7d0a3c55-3f52-4b0e-8a7e-2f1f6f0f9b01";
  const line =
    `{"schema":2,"projectId":"${projectId}","eventId":"b2ad43b5-5f0c-4d59-9f0e-6d1c1c6c7a10","actor":"tester",` +
    `"ts":"2026-12-28T00:00:00.000Z","seq":1,"requestId":"t-1","type":"TargetChanged","data":{"target":"${K1}"},` +
    `"fingerprint":"${K1_FINGERPRINT}",` +
    '"checksum":"f1261b5aca0decfe19ccabb8ce4e83d62376c4adf921c769dbec0d847c4f3df0"}\n';
  const saved = {
    "project.json": `{"schema":2,"projectId":"${projectId}","journalFormat":"segmented"}`,
    "events/seg-000001.ndjson": line,
    [objectPath(K1)]: '{"k":1}',
  };
  for (const [file, text] of Object.entries(saved)) {
    fs.mkdirSync(path.dirname(path.join(root, ".adept", file)), { recursive: true });
    fs.writeFileSync(path.join(root, ".adept", file), text);
  }
  const p = new Project(root);
  try {
    assert.deepEqual([p.projectId, p.lastOpenMode, p.events.length], [projectId, "rebuilt", 1]);
    assert.equal(p.bindings.get("oscillator.period")?.target, K1);
    assert.equal(p.verify().ok, true);
  } finally {
    p.close();
  }
  assert.equal(
    fs.readFileSync(path.join(root, ".adept", "events/seg-000001.ndjson"), "utf8"),
    line,
    "and stays as it is",
  );
});

test("empty project projection_meta, ResultCommitted -> Accepted eligibility, Unicode/NULL round-trip, and incremental reopen", t => {
  const root = tempRoot(t);

  // Newly created empty project: head_fingerprint is "" and sequence is 0.
  const empty = new Project(root);
  const projectId = empty.projectId;
  empty.close();

  const dbEmpty = readOnlyIndex(root);
  try {
    const metaRows = plainRows(
      dbEmpty.prepare("SELECT key, value FROM projection_meta ORDER BY key").all() as Array<{
        key: string;
        value: string;
      }>,
    );
    assert.deepEqual(metaRows, [
      { key: "head_fingerprint", value: "" },
      { key: "index_schema", value: "v063b" },
      { key: "project_id", value: projectId },
    ]);
    assert.deepEqual(
      plain(dbEmpty.prepare("SELECT sequence FROM projection WHERE id=1").get() as { sequence: number }),
      {
        sequence: 0,
      },
    );
    assert.deepEqual(plain(dbEmpty.prepare("SELECT COUNT(*) AS n FROM timeline").get() as { n: number }), { n: 0 });
  } finally {
    dbEmpty.close();
  }

  const unicodeLabel = "ΔT = 2π μm · ρ₀ (осциллятор α/β)";
  const unicodeDetail = "Точность ≈ 10⁻⁹ м·с⁻²";
  let targetHash = "";
  let headFingerprint = "";
  let eventCount = 0;

  const p1 = new Project(root);
  try {
    // Ineligible ResultCommitted (failed blocking check) cannot be Accepted.
    const bad = seedEligibleResult(p1, "A0", false);
    assert.throws(
      () =>
        p1.commit({
          requestId: "reject-ineligible-A0",
          type: "Accepted",
          data: { attempt: "A0", expectedAccepted: null, expectedTarget: bad.target },
        }),
      (err: unknown) => err instanceof ServiceError && err.failure?.code === "CANDIDATE_INELIGIBLE",
    );

    const seeded = seedEligibleResult(p1, "A1", true);
    targetHash = seeded.target;

    // Before Accepted: bindings.accepted is NULL in memory and ResultCommitted alone does not bind accepted.
    assert.equal(p1.bindings.get("oscillator.period")?.accepted, null);
  } finally {
    p1.close();
  }

  // Verify SQLite bindings.accepted is NULL on disk prior to Accepted.
  const dbBeforeAccept = readOnlyIndex(root);
  try {
    const preAcceptRow = plain(
      dbBeforeAccept
        .prepare("SELECT binding_id, accepted FROM bindings WHERE binding_id='oscillator.period'")
        .get() as { binding_id: string; accepted: string | null },
    );
    assert.deepEqual(preAcceptRow, { binding_id: "oscillator.period", accepted: null });
  } finally {
    dbBeforeAccept.close();
  }

  const pAccept = new Project(root);
  try {
    // Upsert node with Unicode & scientific symbols, then add an edge with nullable data_json = NULL.
    pAccept.commit({
      requestId: "node-unicode",
      type: "GraphNodeUpserted",
      data: {
        id: "claim:unicode-1",
        kind: "claim",
        label: unicodeLabel,
        status: "active",
        data: { formula: unicodeDetail },
      },
    });
    pAccept.commit({
      requestId: "edge-null-data",
      type: "GraphEdgeAdded",
      data: {
        kind: "supports",
        from: "attempt:A1",
        to: "claim:unicode-1",
      },
    });

    // Commit Accepted for the eligible ResultCommitted candidate.
    pAccept.commit({
      requestId: "accept-A1",
      type: "Accepted",
      data: {
        attempt: "A1",
        expectedAccepted: null,
        expectedTarget: targetHash,
      },
    });

    assert.equal(pAccept.bindings.get("oscillator.period")?.accepted, "A1");
    eventCount = pAccept.events.length;
    headFingerprint = pAccept.events.at(-1)!.fingerprint;
  } finally {
    pAccept.close();
  }

  // Reopen incrementally and close, then verify SQLite tables on disk.
  const p2 = new Project(root);
  try {
    assert.equal(p2.lastOpenMode, "incremental");
    assert.equal(p2.warmStartMethod, "snapshot-delta");
    assert.equal(p2.replayedIntoIndex, 0);
    assert.equal(p2.events.length, eventCount);
    assert.equal(p2.bindings.get("oscillator.period")?.accepted, "A1");
  } finally {
    p2.close();
  }

  const db = readOnlyIndex(root);
  try {
    const metaMap = Object.fromEntries(
      (db.prepare("SELECT key, value FROM projection_meta").all() as Array<{ key: string; value: string }>).map(r => [
        r.key,
        r.value,
      ]),
    );
    assert.deepEqual(metaMap, {
      project_id: projectId,
      index_schema: "v063b",
      head_fingerprint: headFingerprint,
    });

    assert.deepEqual(plain(db.prepare("SELECT sequence FROM projection WHERE id=1").get() as { sequence: number }), {
      sequence: eventCount,
    });
    assert.deepEqual(plain(db.prepare("SELECT COUNT(*) AS n FROM timeline").get() as { n: number }), {
      n: eventCount,
    });

    const bindingRow = db
      .prepare(
        "SELECT binding_id, label, target, accepted, data_json FROM bindings WHERE binding_id='oscillator.period'",
      )
      .get() as { binding_id: string; label: string; target: string; accepted: string | null; data_json: string };
    assert.equal(bindingRow.binding_id, "oscillator.period");
    assert.equal(bindingRow.target, targetHash);
    assert.equal(bindingRow.accepted, "A1");
    const parsedBinding = JSON.parse(bindingRow.data_json) as { accepted: string | null; target: string };
    assert.equal(parsedBinding.accepted, "A1");
    assert.equal(parsedBinding.target, targetHash);

    const unicodeRow = db
      .prepare("SELECT id, kind, label, status, data_json FROM graph_nodes WHERE id='claim:unicode-1'")
      .get() as { id: string; kind: string; label: string; status: string | null; data_json: string };
    assert.equal(unicodeRow.label, unicodeLabel);
    assert.equal(unicodeRow.status, "active");
    assert.deepEqual(JSON.parse(unicodeRow.data_json), { formula: unicodeDetail });

    const edgeRow = db
      .prepare(
        "SELECT id, kind, from_node, to_node, data_json FROM graph_edges WHERE id='supports:attempt:A1->claim:unicode-1'",
      )
      .get() as { id: string; kind: string; from_node: string; to_node: string; data_json: string | null };
    assert.equal(edgeRow.kind, "supports");
    assert.equal(edgeRow.from_node, "attempt:A1");
    assert.equal(edgeRow.to_node, "claim:unicode-1");
    assert.equal(edgeRow.data_json, null);

    const timelineRows = db.prepare("SELECT seq, kind, request FROM timeline ORDER BY seq").all() as Array<{
      seq: number;
      kind: string;
      request: string;
    }>;
    assert.deepEqual(
      timelineRows.map(r => r.kind),
      [
        "TargetChanged",
        "RunRequested",
        "ResultCommitted",
        "TargetChanged",
        "RunRequested",
        "ResultCommitted",
        "GraphNodeUpserted",
        "GraphEdgeAdded",
        "Accepted",
      ],
    );
  } finally {
    db.close();
  }
});

test("deleting index.sqlite and sidecars rebuilds identical SQLite projection", t => {
  const root = tempRoot(t);
  const adeptDir = path.join(root, ".adept");
  const indexPath = path.join(adeptDir, "index.sqlite");

  const p1 = new Project(root);
  let eventCount = 0;
  try {
    const { target } = seedEligibleResult(p1, "A1");
    p1.commit({
      requestId: "node-1",
      type: "GraphNodeUpserted",
      data: { id: "claim:c1", kind: "claim", label: "Claim α", data: { unit: "μm" } },
    });
    p1.commit({
      requestId: "edge-1",
      type: "GraphEdgeAdded",
      data: { kind: "supports", from: "attempt:A1", to: "claim:c1" },
    });
    p1.commit({
      requestId: "accept-1",
      type: "Accepted",
      data: { attempt: "A1", expectedAccepted: null, expectedTarget: target },
    });
    eventCount = p1.events.length;
  } finally {
    p1.close();
  }

  const dbBefore = readOnlyIndex(root);
  const dumpBefore = dumpAllTables(dbBefore);
  dbBefore.close();

  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(indexPath + suffix, { force: true });
  }

  const pRebuilt = new Project(root);
  try {
    assert.equal(pRebuilt.lastOpenMode, "rebuilt");
    assert.equal(pRebuilt.warmStartMethod, "full-replay");
    assert.equal(pRebuilt.replayedIntoIndex, eventCount);
  } finally {
    pRebuilt.close();
  }

  const dbAfter = readOnlyIndex(root);
  const dumpAfter = dumpAllTables(dbAfter);
  dbAfter.close();

  assert.deepEqual(dumpAfter, dumpBefore);
});

test("projection_meta and projection.sequence mismatches trigger safe rebuilt fallback", t => {
  const cases: Array<{ name: string; mutate: (db: DatabaseSync) => void }> = [
    {
      name: "index_schema mismatch",
      mutate: db => db.prepare("UPDATE projection_meta SET value='v999' WHERE key='index_schema'").run(),
    },
    {
      name: "project_id mismatch",
      mutate: db =>
        db
          .prepare("UPDATE projection_meta SET value='00000000-0000-4000-8000-000000000000' WHERE key='project_id'")
          .run(),
    },
    {
      name: "head_fingerprint mismatch",
      mutate: db => db.prepare("UPDATE projection_meta SET value='deadbeef' WHERE key='head_fingerprint'").run(),
    },
    {
      name: "projection.sequence mismatch",
      mutate: db => db.prepare("UPDATE projection SET sequence = sequence + 5 WHERE id=1").run(),
    },
  ];

  for (const item of cases) {
    const root = tempRoot(t, "adept-sqlite-mismatch-");
    const indexPath = path.join(root, ".adept", "index.sqlite");
    let eventCount = 0;
    let expectedHead = "";
    let projectId = "";

    const p1 = new Project(root);
    try {
      const h = p1.json({ val: 1 });
      p1.commit({ requestId: "t1", type: "TargetChanged", data: { target: h } });
      p1.commit({
        requestId: "n1",
        type: "GraphNodeUpserted",
        data: { id: "claim:m1", kind: "claim", label: "Mismatch check" },
      });
      eventCount = p1.events.length;
      expectedHead = p1.events.at(-1)!.fingerprint;
      projectId = p1.projectId;
    } finally {
      p1.close();
    }

    const rw = new DatabaseSync(indexPath);
    try {
      item.mutate(rw);
    } finally {
      rw.close();
    }

    const p2 = new Project(root);
    try {
      assert.equal(p2.lastOpenMode, "rebuilt", `${item.name}: expected rebuilt`);
      assert.equal(p2.warmStartMethod, "full-replay", `${item.name}: expected full-replay`);
      assert.equal(p2.replayedIntoIndex, eventCount, `${item.name}: expected full event replay`);
    } finally {
      p2.close();
    }

    const ro = readOnlyIndex(root);
    try {
      assert.deepEqual(plain(ro.prepare("SELECT sequence FROM projection WHERE id=1").get() as { sequence: number }), {
        sequence: eventCount,
      });
      assert.deepEqual(
        plain(ro.prepare("SELECT value FROM projection_meta WHERE key='index_schema'").get() as { value: string }),
        { value: "v063b" },
      );
      assert.deepEqual(
        plain(ro.prepare("SELECT value FROM projection_meta WHERE key='project_id'").get() as { value: string }),
        { value: projectId },
      );
      assert.deepEqual(
        plain(ro.prepare("SELECT value FROM projection_meta WHERE key='head_fingerprint'").get() as { value: string }),
        { value: expectedHead },
      );
    } finally {
      ro.close();
    }
  }
});

test("corrupt index.sqlite fails with ERR_SQLITE_ERROR and schema 3 fails with PROJECT_TOO_NEW", t => {
  const corruptRoot = tempRoot(t, "adept-sqlite-corrupt-");
  const p1 = new Project(corruptRoot);
  p1.close();

  const indexPath = path.join(corruptRoot, ".adept", "index.sqlite");
  for (const suffix of ["-wal", "-shm"]) {
    fs.rmSync(indexPath + suffix, { force: true });
  }
  fs.writeFileSync(indexPath, Buffer.from("NOT_A_VALID_SQLITE_DATABASE_HEADER", "utf8"));

  assert.throws(
    () => new Project(corruptRoot),
    (err: unknown) => {
      const e = err as { code?: string; failure?: { code?: string } };
      return e.code === "ERR_SQLITE_ERROR" && e.failure?.code !== "CORRUPT_STORE";
    },
  );

  const newerRoot = tempRoot(t, "adept-schema-too-new-");
  const p2 = new Project(newerRoot);
  const id = p2.projectId;
  p2.close();

  fs.writeFileSync(
    path.join(newerRoot, ".adept", "project.json"),
    JSON.stringify({ schema: 3, projectId: id, journalFormat: "segmented" }),
  );
  assert.throws(
    () => new Project(newerRoot),
    (err: unknown) => err instanceof ServiceError && String(err.failure?.code) === "PROJECT_TOO_NEW",
  );
});

test("fs.readFileSync mock propagates to storage ESM import via syncBuiltinESMExports", t => {
  const root = tempRoot(t, "adept-sqlite-mock-");
  const p1 = new Project(root);
  p1.close();

  const origReadFileSync = fs.readFileSync;
  const projectJsonPath = path.join(root, ".adept", "project.json");
  let sawProjectJsonRead = false;
  const mocked = t.mock.method(fs, "readFileSync", ((file: fs.PathOrFileDescriptor, options?: unknown) => {
    if (typeof file === "string" && path.resolve(file) === projectJsonPath) {
      sawProjectJsonRead = true;
    }
    return origReadFileSync(file, options as never);
  }) as never);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });

  const p2 = new Project(root);
  try {
    assert.equal(sawProjectJsonRead, true);
    assert.equal(p2.projectId, p1.projectId);
  } finally {
    p2.close();
  }
});

test("symlinked index.sqlite is refused pre-open and unlinked safely if placed before DatabaseSync", t => {
  const root = tempRoot(t, "adept-sqlite-symlink-");
  const p1 = new Project(root);
  p1.commit({ requestId: "t1", type: "TargetChanged", data: { target: p1.json({ k: 1 }) } });
  p1.close();

  const adeptDir = path.join(root, ".adept");
  const indexPath = path.join(adeptDir, "index.sqlite");
  const walPath = indexPath + "-wal";
  const shmPath = indexPath + "-shm";

  const outsideTarget = path.join(root, "outside-target.bin");
  const outsideSentinel = Buffer.from("DO_NOT_OVERWRITE_TARGET", "utf8");
  fs.writeFileSync(outsideTarget, outsideSentinel);

  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(indexPath + suffix, { force: true });
  }

  try {
    fs.symlinkSync(outsideTarget, indexPath, "file");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EPERM") {
      return t.skip("symlink creation requires elevated/Developer Mode privileges on this host");
    }
    throw err;
  }

  // Pre-open symlink in .adept is rejected before opening DatabaseSync, leaving target untouched.
  assert.throws(
    () => new Project(root),
    (err: unknown) => err instanceof ServiceError && String(err.failure?.code) === "PROJECT_HAS_LINK",
  );
  assert.deepEqual(fs.readFileSync(outsideTarget), outsideSentinel);
  fs.rmSync(indexPath, { force: true });

  // TOCTOU symlink placed after refuseLinks() is unlinked by Project constructor before opening DatabaseSync.
  const origReadFileSync = fs.readFileSync;
  const projectJsonPath = path.join(adeptDir, "project.json");
  let injected = false;
  const mocked = t.mock.method(fs, "readFileSync", ((file: fs.PathOrFileDescriptor, options?: unknown) => {
    if (!injected && typeof file === "string" && path.resolve(file) === projectJsonPath) {
      injected = true;
      fs.symlinkSync(outsideTarget, indexPath, "file");
      fs.symlinkSync(outsideTarget, walPath, "file");
      fs.symlinkSync(outsideTarget, shmPath, "file");
    }
    return origReadFileSync(file, options as never);
  }) as never);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });

  const p2 = new Project(root);
  try {
    assert.equal(injected, true);
    assert.equal(p2.lastOpenMode, "rebuilt");
    assert.equal(p2.events.length, 1);
    assert.equal(fs.lstatSync(indexPath).isSymbolicLink(), false);
    assert.deepEqual(readHeader(indexPath), SQLITE_MAGIC);
    assert.deepEqual(fs.readFileSync(outsideTarget), outsideSentinel);
  } finally {
    p2.close();
  }
});
