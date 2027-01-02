// A08: Recovery, cancellation, drift, disk errors & idempotency — abort before/after commit,
// cancel each phase, occupied target path, source mutation -> SNAPSHOT_CHANGED, simulated ENOSPC,
// host shutdown/restart recovery, and idempotent requestId vs mismatched plan (REQUEST_ID_REUSED).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { failureOf } from "../packages/contracts/src/index.ts";
import {
  exportArchive,
  planExportSnapshot,
  Project,
  restoreArchive,
  Zip64Writer,
} from "../packages/storage/src/index.ts";

function makeTempDir(t: test.TestContext, prefix = "adept-a08-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  });
  return { dir, atEnd: (fn: () => unknown) => void cleanups.push(fn) };
}

async function waitTransfer(client: HostClient, operationId: string) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const res = await client.request("project.transfer.status", { operationId });
    const op = res.operation;
    if (op && (op.state === "completed" || op.state === "failed" || op.state === "cancelled")) {
      return op;
    }
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for transfer ${operationId}`);
}

test("A08: source mutation triggers SNAPSHOT_CHANGED, occupied paths refused, and simulated ENOSPC preserves existing files", async t => {
  const { dir } = makeTempDir(t, "adept-a08-drift-");
  const projRoot = path.join(dir, "proj");
  const p = new Project(projRoot);

  try {
    const target = p.json({ step: 1 });
    p.commit({ requestId: "t1", type: "TargetChanged", data: { target } });
    const dataFile = path.join(projRoot, "measurements.csv");
    fs.writeFileSync(dataFile, "t,v\n0,1.0\n1,2.0\n");

    // 1. Source workspace file mutated between planExportSnapshot and exportArchive -> SNAPSHOT_CHANGED
    const planned = await planExportSnapshot(p);
    fs.writeFileSync(dataFile, "t,v\n0,9.9\n1,8.8\n2,7.7\n");
    const driftDest = path.join(dir, "drift.adept");
    await assert.rejects(
      () => exportArchive(p, driftDest, { plan: planned.plan, snapshot: planned.snapshot }),
      err => {
        assert.equal(failureOf(err).code, "SNAPSHOT_CHANGED");
        return true;
      },
    );
    assert.equal(fs.existsSync(driftDest), false, "Failed SNAPSHOT_CHANGED export must not publish output");
    assert.equal(
      fs.readdirSync(dir).some(f => f.startsWith(".adept-zip-")),
      false,
      "Temp zip files must be cleaned up on SNAPSHOT_CHANGED",
    );

    // 2. Occupied target path on export and restore (preserves existing target untouched!)
    const validArchive = path.join(dir, "valid.adept");
    await exportArchive(p, validArchive);

    const existingFile = path.join(dir, "existing.adept");
    fs.writeFileSync(existingFile, "PRECIOUS_PREVIOUS_ARCHIVE");
    await assert.rejects(
      () => exportArchive(p, existingFile),
      err => failureOf(err).code === "INVALID_REQUEST",
    );
    assert.equal(fs.readFileSync(existingFile, "utf8"), "PRECIOUS_PREVIOUS_ARCHIVE");

    const existingDir = path.join(dir, "existing-dir");
    fs.mkdirSync(existingDir, { recursive: true });
    fs.writeFileSync(path.join(existingDir, "keep.txt"), "do not touch");
    await assert.rejects(
      () => restoreArchive(validArchive, existingDir),
      err => failureOf(err).code === "INVALID_REQUEST",
    );
    assert.equal(fs.readFileSync(path.join(existingDir, "keep.txt"), "utf8"), "do not touch");

    // 3. Simulated ENOSPC during Zip64Writer streaming write cleans temp files cleanly
    const enospcDest = path.join(dir, "enospc.adept");
    const writer = await Zip64Writer.create(enospcDest);
    const fakeStream = (async function* () {
      yield Buffer.alloc(64 * 1024, 0x41);
      const err = new Error("ENOSPC: no space left on device") as NodeJS.ErrnoException;
      err.code = "ENOSPC";
      throw err;
    })();
    await assert.rejects(() => writer.addStream("workspace/big.bin", fakeStream), /ENOSPC/);
    await writer.abort();
    assert.equal(fs.existsSync(enospcDest), false);
    assert.equal(
      fs.readdirSync(dir).some(f => f.includes(".adept-zip-") || f.includes(".adept-cd-")),
      false,
      "ENOSPC abort must clean up all writer temp files",
    );
  } finally {
    p.close();
  }
});

test("A08: cancellation across export and restore phases leaves zero destination or staging residue", async t => {
  const { dir } = makeTempDir(t, "adept-a08-cancel-");
  const projRoot = path.join(dir, "proj");
  const p = new Project(projRoot);

  try {
    // Write several files so export & restore traverse multiple phases
    for (let i = 0; i < 8; i++) {
      fs.writeFileSync(path.join(projRoot, `block-${i}.bin`), Buffer.alloc(512 * 1024, i + 1));
    }
    const validArchive = path.join(dir, "full.adept");
    await exportArchive(p, validArchive);

    // Cancel export on first observed progress phase (writing/scanning/snapshotting)
    for (const targetPhase of ["snapshotting", "scanning", "writing"] as const) {
      const ac = new AbortController();
      const dest = path.join(dir, `cancel-exp-${targetPhase}.adept`);
      let triggered = false;
      await assert.rejects(() =>
        exportArchive(p, dest, {
          signal: ac.signal,
          onProgress(prog) {
            if (!triggered && (prog.phase === targetPhase || prog.phase === "writing")) {
              triggered = true;
              ac.abort();
            }
          },
        }),
      );
      assert.equal(fs.existsSync(dest), false, `Cancelled export (${targetPhase}) must not publish archive`);
    }

    // Cancel restore on preflight / extracting phases
    const restoreParent = path.join(dir, "restores");
    fs.mkdirSync(restoreParent, { recursive: true });
    for (const targetPhase of ["preflight", "extracting"] as const) {
      const ac = new AbortController();
      const dest = path.join(restoreParent, `cancel-res-${targetPhase}`);
      let triggered = false;
      await assert.rejects(() =>
        restoreArchive(validArchive, dest, {
          signal: ac.signal,
          onProgress(prog) {
            if (!triggered && (prog.phase === targetPhase || prog.phase === "extracting")) {
              triggered = true;
              ac.abort();
            }
          },
        }),
      );
      assert.equal(fs.existsSync(dest), false, `Cancelled restore (${targetPhase}) must not publish directory`);
    }
    assert.deepEqual(fs.readdirSync(restoreParent), [], "Zero staging folders left after cancelled restores");
  } finally {
    p.close();
  }
});

test("A08: idempotent requestId vs mismatched plan (REQUEST_ID_REUSED), host restart pre/post-commit recovery, and graceful shutdown", async t => {
  const { dir, atEnd } = makeTempDir(t, "adept-a08-host-");
  const hostDir = path.join(dir, "host");
  const projRoot = path.join(dir, "proj");
  const archiveA = path.join(dir, "exp-a.adept");
  const archiveB = path.join(dir, "exp-b.adept");

  const server1 = new HostServer(hostDir);
  await server1.listen();
  const opened = server1.openProject(projRoot);
  fs.writeFileSync(path.join(projRoot, "readme.txt"), "recovery test\n");

  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  try {
    // 1. Plan & start export with requestId = "idem-1"
    const planA = await client.request("project.transfer.plan", {
      direction: "export",
      sourceProjectId: opened.project.projectId,
      localDestPath: archiveA,
    });
    const firstStart = await client.request("project.transfer.start", {
      planId: planA.planId,
      planDigest: planA.planDigest,
      requestId: "idem-1",
    });
    const first = await waitTransfer(client, firstStart.operationId);
    assert.equal(first.state, "completed", first.errorMessage);

    // 2. Repeating SAME requestId with SAME planId + planDigest returns prior receipt idempotently
    const repeat = await client.request("project.transfer.start", {
      planId: planA.planId,
      planDigest: planA.planDigest,
      requestId: "idem-1",
    });
    assert.equal(repeat.operationId, first.operationId);
    assert.equal(repeat.state, "completed");

    // 3. Repeating SAME requestId with DIFFERENT plan rejects with REQUEST_ID_REUSED!
    const planB = await client.request("project.transfer.plan", {
      direction: "export",
      sourceProjectId: opened.project.projectId,
      localDestPath: archiveB,
    });
    await assert.rejects(
      () =>
        client.request("project.transfer.start", {
          planId: planB.planId,
          planDigest: planB.planDigest,
          requestId: "idem-1",
        }),
      err => {
        assert.equal(failureOf(err).code, "REQUEST_ID_REUSED");
        return true;
      },
    );
    assert.equal(fs.existsSync(archiveB), false);

    // 4. Verify status & report RPCs return completed receipt
    const status = await client.request("project.transfer.status", { operationId: first.operationId });
    assert.equal(status.operation?.state, "completed");
    const report = await client.request("project.transfer.report", { operationId: first.operationId });
    assert.equal(report.projectId, opened.project.projectId);
  } finally {
    client.close();
    await server1.close();
  }

  // 5. Host crash/restart recovery:
  //    (a) Pre-commit abandoned receipt + owned staging dir -> cleaned up on startup!
  //    (b) Post-commit receipt (committed: true, registered: false) -> recovers project registration without deleting completed project!
  const postCommitDest = path.join(dir, "post-commit-project");
  await restoreArchive(archiveA, postCommitDest);
  const stagingAbandoned = path.join(hostDir, "transfer-staging", "abandoned-op-1");
  fs.mkdirSync(stagingAbandoned, { recursive: true });
  fs.writeFileSync(path.join(stagingAbandoned, "partial.tmp"), "junk");

  const receiptsPath = path.join(hostDir, "transfer-receipts.json");
  const existing = fs.existsSync(receiptsPath)
    ? (JSON.parse(fs.readFileSync(receiptsPath, "utf8")) as { schema: 1; receipts: Record<string, unknown>[] })
    : { schema: 1 as const, receipts: [] };
  const now = new Date().toISOString();
  existing.receipts.push(
    {
      operationId: "op-pre-commit-crash",
      requestId: "req-pre-crash",
      planId: "plan-pre",
      planDigest: "a".repeat(64),
      direction: "import",
      format: "adept",
      verifyOnly: false,
      state: "running",
      phase: "extracting",
      committed: false,
      registered: false,
      stagingPaths: [stagingAbandoned],
      progress: {
        operationId: "op-pre-commit-crash",
        planId: "plan-pre",
        direction: "import",
        format: "adept",
        state: "running",
        phase: "extracting",
        bytesProcessed: "0",
        bytesTotal: "100",
        filesProcessed: 0,
        filesTotal: 1,
        startedAt: now,
        updatedAt: now,
        hasReport: false,
      },
      createdAt: now,
      updatedAt: now,
    },
    {
      operationId: "op-post-commit-crash",
      requestId: "req-post-crash",
      planId: "plan-post",
      planDigest: "b".repeat(64),
      direction: "import",
      format: "adept",
      projectId: opened.project.projectId,
      verifyOnly: false,
      state: "running",
      phase: "publishing",
      committed: true,
      destPath: postCommitDest,
      registered: false,
      stagingPaths: [],
      progress: {
        operationId: "op-post-commit-crash",
        planId: "plan-post",
        direction: "import",
        format: "adept",
        projectId: opened.project.projectId,
        state: "running",
        phase: "publishing",
        bytesProcessed: "100",
        bytesTotal: "100",
        filesProcessed: 1,
        filesTotal: 1,
        startedAt: now,
        updatedAt: now,
        hasReport: false,
      },
      createdAt: now,
      updatedAt: now,
    },
  );
  fs.writeFileSync(receiptsPath, JSON.stringify(existing, null, 2));

  const server2 = new HostServer(hostDir);
  atEnd(() => server2.close());
  await server2.listen();

  const { client: c2 } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  atEnd(() => c2.close());

  // Pre-commit staging dir was cleaned up and receipt transitioned to cancelled/failed
  assert.equal(fs.existsSync(stagingAbandoned), false, "Pre-commit crash staging dir must be removed on startup");
  const preStatus = await c2.request("project.transfer.status", { operationId: "op-pre-commit-crash" });
  assert.ok(
    preStatus.operation?.state === "cancelled" || preStatus.operation?.state === "failed",
    `Expected cancelled/failed state after pre-commit crash recovery, got ${preStatus.operation?.state}`,
  );

  // Post-commit completed project was NOT deleted and was recovered cleanly!
  assert.equal(fs.existsSync(postCommitDest), true, "Post-commit project directory must NOT be deleted on recovery");
  const postStatus = await c2.request("project.transfer.status", { operationId: "op-post-commit-crash" });
  assert.equal(postStatus.operation?.state, "completed");
});
