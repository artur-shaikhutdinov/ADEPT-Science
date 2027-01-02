// A04: External data handling — portable link (default), selective embed + SHA-256 deduplication,
// missing external data -> EXTERNAL_DATA_MISSING read-only lock across IPC & WebSocket interfaces,
// tampered embedded CAS -> CORRUPT_STORE takes strict priority over EXTERNAL_DATA_MISSING,
// and verified local re-bind lifting the read-only lock without transferring trust.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataRpc } from "../apps/server/src/data.ts";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { failureOf } from "../packages/contracts/src/index.ts";
import {
  exportArchive,
  Project,
  restoreArchive,
  verifyArchive,
  ZIP_METHOD_STORE,
  Zip64Reader,
  Zip64Writer,
} from "../packages/storage/src/index.ts";

function makeTempDir(t: test.TestContext, prefix = "adept-a04-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  });
  return { dir, atEnd: (fn: () => unknown) => void cleanups.push(fn) };
}

const COLUMNS = ["x", "y"].map(id => ({ id, label: id, type: "number", nullable: false }));
const OPTIONS = { format: "csv", header: true };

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

async function linkExternal(project: Project, file: string, datasetId: string) {
  const { token } = await dataRpc(project, "dataset.import.begin", { file }, undefined, true);
  return await dataRpc(
    project,
    "dataset.import.commit",
    { token, columns: COLUMNS, options: OPTIONS, packaged: false, datasetId },
    undefined,
    true,
  );
}

test("A04: default link excludes .local/host paths; selective embed deduplicates identical external data and restores cleanly", async t => {
  const { dir, atEnd } = makeTempDir(t, "adept-a04-embed-");
  const hostA = path.join(dir, "host-a");
  const hostB = path.join(dir, "host-b");
  const projRoot = path.join(dir, "proj");
  const csvShared = path.join(dir, "shared.csv");
  const csvOther = path.join(dir, "other.csv");
  fs.writeFileSync(csvShared, "x,y\n1,2\n2,4\n3,6\n");
  fs.writeFileSync(csvOther, "x,y\n10,20\n30,40\n");

  const serverA = new HostServer(hostA);
  atEnd(() => serverA.close());
  await serverA.listen();
  const opened = serverA.openProject(projRoot);
  const p = opened.project;

  // Two external datasets pointing to identical bytes (shared.csv) + one separate external dataset (other.csv)
  const d1 = await linkExternal(p, csvShared, "ds-shared-1");
  const d2 = await linkExternal(p, csvShared, "ds-shared-2");
  const d3 = await linkExternal(p, csvOther, "ds-linked-only");
  assert.equal(d1.digest, d2.digest);

  const { client: ipcA } = await HostClient.connect({ hostDir: hostA, transport: "ipc", clientKind: "test" });
  atEnd(() => ipcA.close());

  // 1. Default export: links only, NO .local files, NO host absolute paths leaked in archive
  const linksOnlyArchive = path.join(dir, "links-only.adept");
  const planLinks = await ipcA.request("project.transfer.plan", {
    direction: "export",
    sourceProjectId: p.projectId,
    localDestPath: linksOnlyArchive,
  });
  assert.equal(planLinks.canProceed, true);
  assert.equal(planLinks.externalDatasets.length, 3);
  assert.ok(planLinks.externalDatasets.every(d => d.selectedMode === "link"));

  const startLinks = await ipcA.request("project.transfer.start", {
    planId: planLinks.planId,
    planDigest: planLinks.planDigest,
    requestId: "a04-links-only",
  });
  const doneLinks = await waitTransfer(ipcA, startLinks.operationId);
  assert.equal(doneLinks.state, "completed", doneLinks.errorMessage);

  const readerLinks = await Zip64Reader.open(linksOnlyArchive);
  try {
    const names: string[] = [];
    for await (const e of readerLinks.entries()) names.push(e.name);
    assert.equal(
      names.some(n => n.endsWith(".local")),
      false,
      "Must never export .adept/external-*.local",
    );
    assert.equal(
      names.some(n => n.includes(d1.digest)),
      false,
      "Links-only mode must not embed external data bytes",
    );
    const inv = await readerLinks.findEntry("inventory.ndjson");
    assert.ok(inv);
    const invText = (await readerLinks.readEntryBuffer(inv)).data.toString("utf8");
    assert.equal(invText.includes(dir), false, "Host filesystem path must never appear in inventory.ndjson");
  } finally {
    await readerLinks.close();
  }

  // 2. Selective embed: embed ds-shared-1 & ds-shared-2 (deduplicated to 1 CAS object), keep ds-linked-only as link!
  const mixedArchive = path.join(dir, "mixed.adept");
  const planMixed = await ipcA.request("project.transfer.plan", {
    direction: "export",
    sourceProjectId: p.projectId,
    localDestPath: mixedArchive,
    options: {
      externalData: [
        { datasetId: "ds-shared-1", revision: 1, digest: d1.digest, mode: "embed" },
        { datasetId: "ds-shared-2", revision: 1, digest: d2.digest, mode: "embed" },
        { datasetId: "ds-linked-only", revision: 1, digest: d3.digest, mode: "link" },
      ],
    },
  });
  assert.equal(planMixed.canProceed, true);
  const startMixed = await ipcA.request("project.transfer.start", {
    planId: planMixed.planId,
    planDigest: planMixed.planDigest,
    requestId: "a04-mixed",
  });
  const doneMixed = await waitTransfer(ipcA, startMixed.operationId);
  assert.equal(doneMixed.state, "completed", doneMixed.errorMessage);

  // Verify deduplication: only ONE physical CAS entry for d1.digest!
  const readerMixed = await Zip64Reader.open(mixedArchive);
  try {
    let matches = 0;
    for await (const e of readerMixed.entries()) {
      if (e.name === `objects/sha256/${d1.digest.slice(0, 2)}/${d1.digest}`) matches++;
    }
    assert.equal(matches, 1, "Deduplicated embedded external dataset must be stored exactly once");
  } finally {
    await readerMixed.close();
  }

  // 3. Restore mixed archive on clean Host B: embedded d1/d2 work, missing d3 triggers EXTERNAL_DATA_MISSING read-only lock
  const restoredDir = path.join(dir, "restored-mixed");
  const restoreRep = await restoreArchive(mixedArchive, restoredDir);
  assert.equal(restoreRep.readOnly, true);
  assert.equal(restoreRep.readOnlyReason, "EXTERNAL_DATA_MISSING");
  assert.equal(restoreRep.missingExternalDatasets.length, 1);
  assert.equal(restoreRep.missingExternalDatasets[0].datasetId, "ds-linked-only");

  const serverB = new HostServer(hostB);
  atEnd(() => serverB.close());
  await serverB.listen();

  const { client: ipcB } = await HostClient.connect({ hostDir: hostB, transport: "ipc", clientKind: "test" });
  const { client: wsB } = await HostClient.connect({ hostDir: hostB, transport: "ws", clientKind: "web" });
  atEnd(() => {
    ipcB.close();
    wsB.close();
  });

  const openedB = await ipcB.request("host.projects.open", { root: restoredDir });
  assert.equal(openedB.readOnly, true);
  assert.equal(openedB.readOnlyReason, "EXTERNAL_DATA_MISSING");
  assert.equal(openedB.trusted, false);

  const listB = await wsB.request("host.projects.list", {});
  const listed = listB.projects.find(item => item.projectId === openedB.projectId)!;
  assert.equal(listed.readOnly, true);
  assert.equal(listed.readOnlyReason, "EXTERNAL_DATA_MISSING");

  // Read-only lock blocks mutations across BOTH IPC and WebSocket interfaces!
  for (const [label, client] of [
    ["IPC", ipcB],
    ["WebSocket", wsB],
  ] as const) {
    await assert.rejects(
      () =>
        client.request(
          "manuscript.document.create",
          { manuscriptId: "blocked", expectedRevision: 0, document: { title: "Blocked", text: "nope" } },
          { projectId: openedB.projectId, requestId: `ro-${label}` },
        ),
      err => {
        assert.equal(
          failureOf(err).code,
          "EXTERNAL_DATA_MISSING",
          `${label} mutation must fail with EXTERNAL_DATA_MISSING`,
        );
        return true;
      },
    );
    await assert.rejects(
      () => client.request("thread.create", { title: "Blocked thread" }, { projectId: openedB.projectId }),
      err => failureOf(err).code === "EXTERNAL_DATA_MISSING",
      `${label} thread.create must be blocked in read-only mode`,
    );
  }

  // Read-only queries still work, AND embedded dataset d1 verifies cleanly!
  const inspectedB = await wsB.request("project.inspect", {}, { projectId: openedB.projectId });
  assert.equal(inspectedB.projectId, openedB.projectId);
  const d1Verify = await ipcB.request(
    "dataset.verify",
    { source: { datasetId: "ds-shared-1", revision: 1, digest: d1.digest } },
    { projectId: openedB.projectId },
  );
  assert.deepEqual(d1Verify, { ok: true });

  // 4. Verified re-bind: wrong file rejected, WS rejected, exact matching file over IPC lifts read-only lock while keeping trusted=false!
  const wrongFile = path.join(dir, "wrong.csv");
  fs.writeFileSync(wrongFile, "x,y\n99,99\n");

  await assert.rejects(
    () =>
      ipcB.request(
        "dataset.relink",
        { source: { datasetId: "ds-linked-only", revision: 1, digest: d3.digest }, file: wrongFile },
        { projectId: openedB.projectId },
      ),
    /other contents|mismatch|digest|size|corrupt|external/i,
  );
  await assert.rejects(
    () =>
      wsB.request(
        "dataset.relink",
        { source: { datasetId: "ds-linked-only", revision: 1, digest: d3.digest }, file: csvOther },
        { projectId: openedB.projectId },
      ),
    /local|relink|unauthorized/i,
  );

  // Re-bind with exact original file over IPC
  const relinked = await ipcB.request(
    "dataset.relink",
    { source: { datasetId: "ds-linked-only", revision: 1, digest: d3.digest }, file: csvOther },
    { projectId: openedB.projectId },
  );
  assert.equal(relinked, true);

  // Read-only lock is now lifted, mutations succeed, and trust remains FALSE!
  const listAfter = await wsB.request("host.projects.list", {});
  const listedAfter = listAfter.projects.find(item => item.projectId === openedB.projectId)!;
  assert.equal(Boolean(listedAfter.readOnly), false);
  assert.equal(listedAfter.readOnlyReason, undefined);
  assert.equal(listedAfter.trusted, false, "Lifting read-only lock must NOT grant execution trust");

  const createdMs = await wsB.request(
    "manuscript.document.create",
    { manuscriptId: "unlocked-doc", expectedRevision: 0, document: { title: "Unlocked", text: "now writable" } },
    { projectId: openedB.projectId, requestId: "after-relink" },
  );
  assert.equal(createdMs.manuscriptId, "unlocked-doc");
});

test("A04: tampered embedded CAS gives CORRUPT_STORE taking strict priority over EXTERNAL_DATA_MISSING", async t => {
  const { dir, atEnd } = makeTempDir(t, "adept-a04-priority-");
  const projRoot = path.join(dir, "proj");
  const csv1 = path.join(dir, "d1.csv");
  const csv2 = path.join(dir, "d2.csv");
  fs.writeFileSync(csv1, "x,y\n1,2\n3,4\n");
  fs.writeFileSync(csv2, "x,y\n5,6\n7,8\n");

  const p = new Project(projRoot);
  try {
    const d1 = await linkExternal(p, csv1, "ext-embedded");
    const d2 = await linkExternal(p, csv2, "ext-missing");

    const archive = path.join(dir, "with-embed.adept");
    await exportArchive(p, archive, {
      resolveExternalDatasetFile: h => (h === d1.digest ? csv1 : h === d2.digest ? csv2 : null),
      options: {
        externalData: [
          { datasetId: "ext-embedded", revision: 1, digest: d1.digest, mode: "embed" },
          { datasetId: "ext-missing", revision: 1, digest: d2.digest, mode: "link" },
        ],
      },
    });

    // Case 1: Tamper embedded external CAS object inside the archive -> CORRUPT_STORE blocks restore & verify
    const tamperedArchive = path.join(dir, "tampered-embed.adept");
    const reader = await Zip64Reader.open(archive);
    const entries: Array<{ name: string; data: Buffer; method: number }> = [];
    try {
      for await (const e of reader.entries()) {
        const buf = (await reader.readEntryBuffer(e, 4 * 1024 * 1024)).data;
        entries.push({ name: e.name, data: buf, method: e.method });
      }
    } finally {
      await reader.close();
    }
    const casTarget = `objects/sha256/${d1.digest.slice(0, 2)}/${d1.digest}`;
    const targetEntry = entries.find(e => e.name === casTarget)!;
    targetEntry.data = Buffer.from("TAMPERED_BYTES_000");
    const writer = await Zip64Writer.create(tamperedArchive);
    try {
      for (const e of entries) {
        await writer.addBuffer(e.name, e.data, { method: e.method === ZIP_METHOD_STORE ? 0 : 8 });
      }
      await writer.finalize();
    } catch (err) {
      await writer.abort();
      throw err;
    }

    const blockedDest = path.join(dir, "blocked-dest");
    await assert.rejects(
      () => verifyArchive(tamperedArchive),
      err => failureOf(err).code === "CORRUPT_STORE",
    );
    await assert.rejects(
      () => restoreArchive(tamperedArchive, blockedDest),
      err => failureOf(err).code === "CORRUPT_STORE",
    );
    assert.equal(fs.existsSync(blockedDest), false, "CORRUPT_STORE must block directory publication");

    // Case 2: Valid restore (has embedded d1 AND missing d2), then tamper embedded CAS on disk ->
    // opening in HostServer MUST throw CORRUPT_STORE (priority over EXTERNAL_DATA_MISSING)!
    const restored = path.join(dir, "restored-ok");
    await restoreArchive(archive, restored);
    const diskCas = path.join(restored, ".adept", "objects", "sha256", d1.digest.slice(0, 2), d1.digest);
    const origBytes = fs.readFileSync(diskCas);
    const flipped = Buffer.from(origBytes);
    flipped[0] ^= 0xff;
    fs.writeFileSync(diskCas, flipped);

    const hostDir = path.join(dir, "host-corrupt");
    const server = new HostServer(hostDir);
    atEnd(() => server.close());
    assert.throws(
      () => server.openProject(restored),
      err => {
        assert.equal(
          failureOf(err).code,
          "CORRUPT_STORE",
          "Tampered embedded CAS must raise CORRUPT_STORE over EXTERNAL_DATA_MISSING",
        );
        return true;
      },
    );
  } finally {
    p.close();
  }
});
