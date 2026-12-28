import { migrateArchive } from "../scripts/migrate-science-v2.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Project } from "../src/storage.ts";
import { bindingId } from "../src/review.ts";

test("review compares the observed binding and target independently of unrelated sequence changes [US-070][US-071]", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-preconditions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync(process.execPath, [fileURLToPath(new URL("./crash-worker.ts", import.meta.url)), root]);
  const p = new Project(root);
  try {
    const cmd = {
      projectId: p.projectId,
      requestId: "publish-R1",
      bindingId,
      candidate: "R1",
      decision: "Accepted",
      expectedAccepted: null,
      expectedTarget: p.target,
    };
    const { source, target, environment } = p.jobs.get("R1")!;
    p.commit({
      requestId: "background",
      type: "RunRequested",
      data: { source, target, environment, attempt: "background" },
    });
    for (const delta of [{ expectedTarget: "other" }, { expectedAccepted: "other" }]) {
      assert.throws(
        () => p.review({ ...cmd, ...delta }),
        (e: any) => e.failure?.code === "REVIEW_CONFLICT",
      );
    }
    assert.equal(p.review(cmd).seq, 5);
    // Build the original P0 wire format from precisely the fields present in schema 1.
    const archive = path.join(root, "portable.json");
    p.archive(archive);
    const data = JSON.parse(fs.readFileSync(archive, "utf8"));
    const legacy = data.events.map(({ type, data, requestId, seq, fingerprint }: any) => ({
      schema: 1,
      type,
      data,
      requestId,
      seq,
      fingerprint,
    }));
    fs.writeFileSync(archive, JSON.stringify({ schema: 1, objects: data.objects, events: legacy }));
    const copy = path.join(root, "old");
    migrateArchive(archive, copy);
    const old = new Project(copy);
    try {
      assert.deepEqual(
        old.events.map(e => e.requestId),
        legacy.map((e: any) => e.requestId),
      );
      const receipt = old.review({ ...cmd, projectId: old.projectId });
      assert.equal(receipt.seq, 5);
      assert.equal(receipt.actor, "unknown");
      assert.deepEqual(old.receipt(old.projectId, "publish-R1"), receipt);
      assert.equal(old.summary().accepted, "R1");
    } finally {
      old.close();
    }
  } finally {
    p.close();
  }
});

test("failed index write fences the writer until replay; receipt survives replay and later edits", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-review-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync(process.execPath, [fileURLToPath(new URL("./crash-worker.ts", import.meta.url)), root]);
  let p = new Project(root);
  const cmd = {
    projectId: p.projectId,
    requestId: "review",
    bindingId,
    candidate: "R1",
    decision: "Accepted",
    expectedAccepted: null,
    expectedTarget: p.target,
  };
  const index = new DatabaseSync(path.join(p.dir, "index.sqlite"));
  try {
    index.exec(
      "CREATE TRIGGER fail BEFORE UPDATE ON projection BEGIN SELECT RAISE(FAIL,'injected index failure'); END",
    );
    assert.throws(
      () => p.review(cmd),
      (err: any) => err.failure?.code === "RECOVERY_REQUIRED",
    );
    assert.throws(
      () => p.review({ ...cmd, requestId: "other" }),
      (err: any) => err.failure?.code === "RECOVERY_REQUIRED",
    );
  } finally {
    p.close();
  }
  try {
    assert.equal(index.prepare("SELECT sequence FROM projection").get()?.sequence, 3);
    assert.equal(index.prepare("SELECT COUNT(*) AS n FROM timeline").get()?.n, 3);
    index.exec("DROP TRIGGER fail");
  } finally {
    index.close();
  }
  p = new Project(root);
  try {
    const receipt = p.receipt(p.projectId, cmd.requestId);
    assert.equal(receipt?.seq, 4);
    p.commit({ requestId: "change", type: "TargetChanged", data: { target: p.json({ k: 9 }) } });
    assert.deepEqual(p.review(cmd), receipt);
    assert.throws(
      () => p.review({ ...cmd, decision: "Rejected", reason: "changed my mind" }),
      (err: any) => err.failure?.code === "REQUEST_ID_REUSED",
    );
    assert.throws(
      () => p.review({ ...cmd, projectId: "wrong" }),
      (err: any) => err.failure?.code === "PROJECT_MISMATCH",
    );
    assert.equal(p.subscribe(p.projectId, 4).events.length, 1);
    assert.equal(p.receipt(p.projectId, "absent"), null);
  } finally {
    p.close();
  }
  const segFile = path.join(root, ".adept", "events", "seg-000001.ndjson");
  const lines = fs.readFileSync(segFile, "utf8").trimEnd().split("\n");
  const record = JSON.parse(lines[3]);
  lines[3] = JSON.stringify({ ...record, actor: "changed" });
  fs.writeFileSync(segFile, lines.join("\n") + "\n");
  assert.throws(() => new Project(root), /seg-000001\.ndjson:4.*checksum/);
});

test("FUN-02: ingress refuses a rejection without a reason; older reason-less Rejected events still replay [US-031][US-070]", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-reason-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync(process.execPath, [fileURLToPath(new URL("./crash-worker.ts", import.meta.url)), root]);
  let p = new Project(root);
  const cmd = {
    projectId: p.projectId,
    requestId: "reject-R1",
    bindingId,
    candidate: "R1",
    decision: "Rejected",
    expectedAccepted: null,
    expectedTarget: p.target,
  };
  try {
    const sequence = p.summary().sequence;
    for (const reason of [undefined, "", "   "]) {
      const c = reason === undefined ? cmd : { ...cmd, reason };
      assert.throws(
        () => p.reviewBinding(c),
        (err: any) => err.failure?.code === "INVALID_REQUEST",
      );
      assert.throws(
        () => p.review(c),
        (err: any) => err.failure?.code === "INVALID_REQUEST",
      );
    }
    assert.equal(p.summary().sequence, sequence, "a refused rejection appends nothing");
    assert.equal(p.receipt(p.projectId, "reject-R1"), null);
    // A journal written before FUN-02 can hold a Rejected event without a reason: commit one below the ingress check.
    const legacy = p.commit({
      requestId: "legacy-reject",
      type: "Rejected",
      data: { attempt: "R1", expectedTarget: p.target, expectedAccepted: null },
    });
    assert.equal(legacy.seq, sequence + 1);
  } finally {
    p.close();
  }
  p = new Project(root);
  try {
    const receipt = p.receipt(p.projectId, "legacy-reject");
    assert.equal(receipt?.decision, "Rejected");
    assert.equal(receipt?.reason, undefined);
    assert.ok(receipt?.at && Number.isFinite(Date.parse(receipt.at)), "the receipt carries the commit time");
    const summary = p.summary();
    assert.equal(summary.attempts.find((a: any) => a.id === "R1")?.review, "Rejected");
    assert.equal(p.verify().ok, true);
  } finally {
    p.close();
  }
});

test("FUN-02: receipts restored from a snapshot written before Receipt.at get their time from the journal", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-receipt-at-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync(process.execPath, [fileURLToPath(new URL("./crash-worker.ts", import.meta.url)), root]);
  let p = new Project(root);
  let expected = "";
  try {
    const receipt = p.review({
      projectId: p.projectId,
      requestId: "reject-R1",
      bindingId,
      candidate: "R1",
      decision: "Rejected",
      expectedAccepted: null,
      expectedTarget: p.target,
      reason: "NaN",
    });
    assert.ok(receipt.at);
    expected = receipt.at;
  } finally {
    p.close();
  }
  // Rewrite the snapshot as an older build would have written it: the same state, but receipts without `at`.
  const snapshotPath = path.join(root, ".adept", "snapshot-head.json");
  const snap = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
  const strip = (r: any) => {
    delete r.at;
  };
  for (const [, r] of snap.state.reviews) strip(r);
  for (const [, b] of snap.state.bindings) Object.values(b.reviews).forEach(strip);
  assert.ok(!JSON.stringify(snap.state.reviews).includes(expected));
  fs.writeFileSync(snapshotPath, JSON.stringify(snap));

  p = new Project(root);
  try {
    assert.equal((p as any).warmStartMethod, "snapshot-delta", "the old snapshot was used, not a full replay");
    const r1 = p.summary().attempts.find((a: any) => a.id === "R1");
    assert.equal(r1?.receipt?.at, expected);
    assert.equal(r1?.receipt?.reason, "NaN");
  } finally {
    p.close();
  }
});
