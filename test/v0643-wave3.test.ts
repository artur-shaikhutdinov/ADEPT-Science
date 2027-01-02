import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applySelectionSchema,
  editNotebook,
  gitIntent,
  leanTarget,
  skillCopyEventSchema,
  unitSkillRunSchema,
  worktreeGitCompletedSchema,
} from "../packages/contracts/src/index.ts";
import * as browserContracts from "../packages/contracts/src/browser.ts";
import { allowSkillCopy } from "../packages/domain/src/skill-selection.ts";
import { previewImpact } from "../packages/domain/src/impact.ts";
import { Project } from "../packages/storage/src/index.ts";
import { moveSnapshot } from "../apps/server/src/data.ts";
import { isWorktreeOpening } from "../apps/server/src/worktrees.ts";
import { environmentManager } from "../apps/server/src/environment-manager.ts";
import { nativeProfileByDigest } from "../packages/execution/src/native-cells.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const OID_A = "1".repeat(40);
const OID_B = "2".repeat(40);

test("ME-08: contracts enforce unique apply paths, strict git refs, bounds, path traversal and notebookLimit", () => {
  // Duplicate choice paths rejected.
  assert.equal(
    applySelectionSchema.safeParse({
      worktreeId: randomUUID(),
      reviewDigest: SHA_A,
      paths: ["a.txt"],
      choices: [{ path: "a.txt" }, { path: "a.txt" }],
    }).success,
    false,
  );

  // Strict git ref validation & size cap on gitIntent.
  const validIntent = {
    worktreeId: randomUUID(),
    step: "author" as const,
    reviewDigest: SHA_A,
    base: OID_A,
    parent: OID_A,
    target: OID_B,
    ref: "refs/heads/main",
    objects: [],
    diff: SHA_A,
    files: [],
    primaryIndex: SHA_B,
  };
  assert.equal(gitIntent.safeParse({ ...validIntent, ref: "refs/heads/bad..ref" }).success, false);
  assert.equal(gitIntent.safeParse(validIntent).success, true);

  // worktreeGitCompletedSchema validates intentId/commit/aborted.
  assert.equal(worktreeGitCompletedSchema.safeParse({ intentId: randomUUID(), commit: OID_A }).success, true);
  assert.equal(worktreeGitCompletedSchema.safeParse({ intentId: "not-a-uuid", commit: OID_A }).success, false);

  // unitSkillRunSchema and leanTarget bounds.
  assert.equal(
    unitSkillRunSchema.safeParse({
      pinEventId: randomUUID(),
      input: { value: 1, fromUnit: "m", toUnit: "cm" },
      result: { passed: false, error: "x".repeat(2049) },
    }).success,
    false,
  );
  assert.equal(leanTarget.safeParse({ kind: "artifact", attemptId: "a".repeat(161), artifactId: "x" }).success, false);

  // skillCopyEventSchema rejects path traversal.
  assert.equal(
    skillCopyEventSchema.safeParse({
      pinEventId: randomUUID(),
      policyEventId: randomUUID(),
      consent: { sourceId: "project", skillId: "demo", version: "1.0.0", digest: SHA_A },
      files: [
        { path: "SKILL.md", digest: SHA_A, size: 10 },
        { path: "../escape.txt", digest: SHA_B, size: 10 },
      ],
    }).success,
    false,
  );

  // editNotebook enforces 16 MiB notebookLimit.
  const base = new TextEncoder().encode(JSON.stringify({ nbformat: 4, nbformat_minor: 5, cells: [], metadata: {} }));
  assert.throws(
    () => editNotebook(base, new Map(), [{ kind: "raw", id: "huge", source: "x".repeat(17 * 1024 * 1024) }]),
    /too large/i,
  );

  // browser.ts re-exports leanTarget.
  assert.ok("leanTarget" in browserContracts);

  // allowSkillCopy respects libraryAllowsCopy === false.
  const pin = { sourceId: "git:lib@" + OID_A, skillId: "demo", version: "1.0.0", digest: SHA_A };
  assert.equal(
    allowSkillCopy(
      {
        ...pin,
        libraryAllowsCopy: false,
        manifest: {
          schema: 1,
          skillId: "demo",
          version: "1.0.0",
          title: "Demo",
          inputs: ["x"],
          outputs: ["y"],
          dependencies: [],
          permissions: [],
          distribution: "copy-permitted",
        },
        files: [],
      },
      { priority: [], allowCopy: true },
      pin,
    ),
    false,
  );
});

test("ME-09 & ME-10: previewImpact diamond supports, domain event validation, and SQLite graph_edges scope parity", t => {
  const graph = {
    projectId: "p1",
    sequence: 1,
    nodes: [
      { id: "root", kind: "dataset", label: "Root", data: {} },
      { id: "s1", kind: "evidence", label: "S1", data: {} },
      { id: "s2", kind: "evidence", label: "S2", data: {} },
      { id: "claim", kind: "claim", label: "Claim", data: {} },
    ],
    edges: [
      { id: "e1", from: "s1", to: "root", kind: "derivedFrom" as const },
      { id: "e2", from: "s2", to: "root", kind: "derivedFrom" as const },
      {
        id: "e3",
        from: "s1",
        to: "claim",
        kind: "supports" as const,
        scope: { parameter: "T", lower: 0, upper: 100 },
      },
      {
        id: "e4",
        from: "s2",
        to: "claim",
        kind: "supports" as const,
        scope: { parameter: "T", lower: 100, upper: 200 },
      },
    ],
  };
  const impacts = previewImpact(graph as never, "root");
  assert.ok(
    impacts.some(item => item.id === "claim"),
    "claim should be impacted once all supporters are impacted",
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v0643-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  const project = new Project(dir);
  try {
    // ME-10: SQLite graph_edges preserves scope & compatibleWith across GraphScopeChanged.
    project.commit({
      requestId: randomUUID(),
      type: "GraphNodeUpserted",
      data: { id: "n1", kind: "hypothesis", label: "H1", data: {} },
    });
    project.commit({
      requestId: randomUUID(),
      type: "GraphNodeUpserted",
      data: { id: "n2", kind: "claim", label: "C1", data: {} },
    });
    project.commit({
      requestId: randomUUID(),
      type: "GraphNodeUpserted",
      data: { id: "n3", kind: "hypothesis", label: "H2", data: {} },
    });
    const a1 = project.commit({
      requestId: randomUUID(),
      type: "GraphScopeChanged",
      data: {
        expectedSequence: project.graphSnapshot().sequence,
        change: {
          action: "add",
          kind: "exception",
          from: "n1",
          to: "n2",
          scope: { parameter: "T", lower: 10, upper: 20 },
        },
      },
    });
    const a2 = project.commit({
      requestId: randomUUID(),
      type: "GraphScopeChanged",
      data: {
        expectedSequence: project.graphSnapshot().sequence,
        change: {
          action: "add",
          kind: "exception",
          from: "n3",
          to: "n2",
          scope: { parameter: "T", lower: 15, upper: 25 },
        },
      },
    });
    const gMid = project.graphSnapshot();
    const scopedEdges = gMid.edges.filter(e => e.scope?.parameter === "T");
    assert.equal(scopedEdges.length, 2);
    const e1 = scopedEdges.find(e => e.from === "n1")!.id;
    const e2 = scopedEdges.find(e => e.from === "n3")!.id;
    assert.ok(a1.seq > 0 && a2.seq > 0);

    project.commit({
      requestId: randomUUID(),
      type: "GraphScopeChanged",
      data: {
        expectedSequence: gMid.sequence,
        change: {
          action: "resolve",
          left: e1,
          right: e2,
          decision: "compatible",
          reason: "Different regimes",
        },
      },
    });

    const g1 = project.graphSnapshot();
    const edge1 = g1.edges.find(e => e.id === e1);
    assert.deepEqual(edge1?.scope, { parameter: "T", lower: 10, upper: 20 });
    assert.ok(edge1?.compatibleWith?.includes(e2));

    // ME-09: NotebookBatchStarted with nonexistent live.after is rejected.
    const nbDigest = project.put(Buffer.from("{}"));
    const nb = project.commit({
      requestId: randomUUID(),
      type: "NotebookSaved",
      data: {
        notebookId: randomUUID(),
        name: "n.ipynb",
        digest: nbDigest,
        size: 2,
        cells: 1,
        previous: null,
        revision: 1,
      },
    });
    assert.throws(
      () =>
        project.commit({
          requestId: randomUUID(),
          type: "NotebookBatchStarted",
          data: {
            runId: randomUUID(),
            versionId: nb.eventId,
            positions: [0],
            engine: "python",
            profileDigest: SHA_A,
            live: { after: randomUUID() },
          },
        }),
      /Invalid|predecessor|batch/i,
    );

    // ME-12: isWorktreeOpening returns false for idle project.
    assert.equal(isWorktreeOpening(project, randomUUID()), false);
  } finally {
    project.close();
  }

  // Reopen and confirm SQLite projection preserves scope & compatibleWith.
  const reopened = new Project(dir);
  try {
    const g2 = reopened.graphSnapshot();
    assert.equal(g2.edges.filter(e => e.scope?.parameter === "T").length, 2);
    assert.equal(g2.edges.filter(e => (e.compatibleWith?.length ?? 0) > 0).length, 1);
  } finally {
    reopened.close();
  }
});

test("ME-07 & ME-12: pinned kernel lookup, per-project R pendingSource guard, moveSnapshot containment and import validation", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v0643-server-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  // ME-07: nativeProfileByDigest rejects cleanly when host has no toolchains.
  await assert.rejects(nativeProfileByDigest(dir, "r", SHA_A));
  await assert.rejects(nativeProfileByDigest(dir, "julia", SHA_A));

  // ME-07: environmentManager rejects build for non-R engine.
  const manage = environmentManager();
  await assert.rejects(
    manage(
      dir,
      "proj-a",
      { engine: "julia", operationId: randomUUID(), action: { kind: "build", planDigest: SHA_A } },
      () => {},
    ),
    /Review the source package first|only supported for R/i,
  );

  // ME-12: moveSnapshot rejects moving into a subdirectory of itself.
  const src = path.join(dir, "snap");
  fs.mkdirSync(src, { recursive: true });
  await assert.rejects(moveSnapshot(src, path.join(src, "nested")), /New directory required/i);

  // ME-12: moveSnapshot import rejects "snapshot.json" in meta.hashes on schema 2.
  const badExport = path.join(dir, "bad-export");
  fs.mkdirSync(badExport, { recursive: true });
  fs.writeFileSync(
    path.join(badExport, "snapshot.json"),
    JSON.stringify({
      schema: 2,
      projectId: randomUUID(),
      journalSeq: 0,
      exportedAt: new Date().toISOString(),
      hashes: { "snapshot.json": SHA_A },
    }),
  );
  const dest = path.join(dir, "dest");
  await assert.rejects(moveSnapshot(badExport, dest), /Unexpected|Invalid|snapshot|skills/i);
});
