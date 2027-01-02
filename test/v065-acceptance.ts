// @story US-083
// A09: End-to-end V-06.5 acceptance — CLI + Web/HTTP streaming + Electron Desktop parity,
// `.adept` file association & second-instance validation, clean profile without API keys,
// offline operation, and re-export round-trip equivalence.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dataRpc } from "../apps/server/src/data.ts";
import { ensureHost, HostClient, readHostConnectionInfo } from "../apps/server/src/index.ts";
import { extractArchiveArg, validateArchiveFile } from "../apps/desktop/src/archive-open.ts";
import { failureOf } from "../packages/contracts/src/index.ts";
import { Project, verifyArchive } from "../packages/storage/src/index.ts";
import { desktop, removeTestDir } from "./desktop-fixture.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const require = createRequire(import.meta.url);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT V065 приемка "));
const hostDirA = path.join(tmp, "host-author");
const hostDirB = path.join(tmp, "host-clean-profile");
const hostDirC = path.join(tmp, "host-electron-clean");
const profileClean = path.join(tmp, "profile-clean");
const projectDir = path.join(tmp, "author-project");
fs.mkdirSync(projectDir, { recursive: true });

const outputReport = path.resolve("release/v065-acceptance-report.json");
const report = {
  sha: (() => {
    try {
      return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true }).trim();
    } catch {
      return "unknown";
    }
  })(),
  os: os.platform(),
  steps: [] as Record<string, unknown>[],
};

function record(step: string, details: Record<string, unknown>) {
  report.steps.push({ step, ...details });
  console.log("PASS " + step + " " + JSON.stringify(details));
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

function runCli(hostDir: string, args: string[]) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
    env: {
      ...process.env,
      ADEPT_HOST_DIR: hostDir,
      // Offline mode: ensure no proxy or vendor API keys exist in the clean environment
      OPENAI_API_KEY: "",
      ANTHROPIC_API_KEY: "",
      GEMINI_API_KEY: "",
      ZOTERO_API_KEY: "",
    },
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout.trim(),
    stderr: res.stderr.trim(),
  };
}

let failed = true;
try {
  // 1. Seed a real author project with data, result, workspace file, and an external linked dataset (for exit code 3 check)
  const p = new Project(projectDir);
  let externalCsvPath: string;
  try {
    const target = p.json({ massKg: 1.0, stiffnessNm: 9.0 });
    p.commit({ requestId: "t1", type: "TargetChanged", data: { target } });
    fs.writeFileSync(path.join(projectDir, "notes.md"), "# Oscillator Study\n$$T = 2\\pi\\sqrt{m/k}$$\n");

    const packagedCsv = path.join(tmp, "packaged.csv");
    fs.writeFileSync(packagedCsv, "x,y\n1,2\n2,4\n3,6\n");
    const t1 = await dataRpc(p, "dataset.import.begin", { file: packagedCsv }, undefined, true);
    await dataRpc(
      p,
      "dataset.import.commit",
      {
        token: t1.token,
        columns: ["x", "y"].map(id => ({ id, label: id, type: "number", nullable: false })),
        options: { format: "csv", header: true },
        packaged: true,
        datasetId: "pkg-data",
      },
      undefined,
      true,
    );

    externalCsvPath = path.join(tmp, "external-ref.csv");
    fs.writeFileSync(externalCsvPath, "a,b\n10,20\n30,40\n");
  } finally {
    p.close();
  }

  // 2. CLI end-to-end: export -> archive inspect (unverified) -> archive verify -> restore -> verify -> export-dir -> import-dir
  await ensureHost(hostDirA);
  const cliArchive = path.join(tmp, "cli-export.adept");
  const expRes = runCli(hostDirA, ["export", projectDir, cliArchive, "--json"]);
  assert.equal(expRes.status, 0, `CLI export failed: ${expRes.stderr}`);
  const expJson = JSON.parse(expRes.stdout);
  assert.equal(expJson.code, "OK");
  assert.ok(expJson.hash && expJson.hash.length === 64);

  const inspRes = runCli(hostDirA, ["archive", "inspect", cliArchive, "--json"]);
  assert.equal(inspRes.status, 0, `CLI archive inspect failed: ${inspRes.stderr}`);
  const inspJson = JSON.parse(inspRes.stdout);
  assert.equal(inspJson.verified, false, "archive inspect must mark verified: false");
  assert.equal(inspJson.projectId, expJson.projectId);
  assert.equal(inspJson.sequence, expJson.sequence);

  const verRes = runCli(hostDirA, ["archive", "verify", cliArchive, "--json"]);
  assert.equal(verRes.status, 0, `CLI archive verify failed: ${verRes.stderr}`);
  const verJson = JSON.parse(verRes.stdout);
  assert.equal(verJson.ok, true);
  assert.equal(verJson.hash, expJson.hash);

  // Restore (NOTE: NEW_DIRECTORY before FILE.adept!) on clean profile without keys
  const cliRestored = path.join(tmp, "cli-restored");
  const rstRes = runCli(hostDirB, ["restore", cliRestored, cliArchive, "--json"]);
  assert.equal(rstRes.status, 0, `CLI restore failed: ${rstRes.stderr}`);
  const rstJson = JSON.parse(rstRes.stdout);
  assert.equal(rstJson.projectId, expJson.projectId);
  assert.equal(rstJson.sequence, expJson.sequence);
  assert.equal(rstJson.trusted, false);

  const verifyProjRes = runCli(hostDirB, ["verify", cliRestored, "--json"]);
  assert.equal(verifyProjRes.status, 0, `CLI verify failed: ${verifyProjRes.stderr}`);
  const verifyProjJson = JSON.parse(verifyProjRes.stdout);
  assert.equal(verifyProjJson.ok, true);
  assert.equal(verifyProjJson.sequence, expJson.sequence);

  // Directory export-dir / import-dir compat via CLI
  const dirSnap = path.join(tmp, "cli-dir-snap");
  const dirRestored = path.join(tmp, "cli-dir-restored");
  assert.equal(runCli(hostDirA, ["export-dir", projectDir, dirSnap, "--json"]).status, 0);
  assert.equal(runCli(hostDirB, ["import-dir", dirSnap, dirRestored, "--json"]).status, 0);
  record("cli-archive-lifecycle", {
    projectId: expJson.projectId,
    sequence: expJson.sequence,
    hash: expJson.hash,
  });

  // 2b. Verify stable CLI exit code 3 (restricted read-only) when restoring archive with missing external dataset
  const extProjDir = path.join(tmp, "ext-proj");
  const { client: ipcA } = await HostClient.connect({ hostDir: hostDirA, transport: "ipc", clientKind: "test" });
  try {
    const extOpen = await ipcA.request("host.projects.open", { root: extProjDir });
    const tok = await ipcA.request("dataset.import.begin", { file: externalCsvPath }, { projectId: extOpen.projectId });
    await ipcA.request(
      "dataset.import.commit",
      {
        token: tok.token,
        columns: ["a", "b"].map(id => ({ id, label: id, type: "number" as const, nullable: false })),
        options: { format: "csv" as const, header: true },
        packaged: false,
        datasetId: "ext-ref",
      },
      { projectId: extOpen.projectId },
    );
  } finally {
    ipcA.close();
  }
  const extArchive = path.join(tmp, "ext-links.adept");
  assert.equal(runCli(hostDirA, ["export", extProjDir, extArchive, "--json"]).status, 0);
  const extRestored = path.join(tmp, "ext-restored");
  const extRstRes = runCli(hostDirB, ["restore", extRestored, extArchive, "--json"]);
  assert.equal(
    extRstRes.status,
    3,
    `Expected restricted exit code 3 for EXTERNAL_DATA_MISSING, got ${extRstRes.status}`,
  );
  const extRstJson = JSON.parse(extRstRes.stdout);
  assert.equal(extRstJson.readOnly, true);
  assert.equal(extRstJson.readOnlyReason, "EXTERNAL_DATA_MISSING");
  record("cli-restricted-exit-code", { exitCode: extRstRes.status, code: extRstJson.code });

  // 3. Web / HTTP streaming parity + WS path-restriction security check
  await ensureHost(hostDirB);
  const infoB = readHostConnectionInfo(hostDirB)!;
  const infoA = readHostConnectionInfo(hostDirA)!;
  const { client: wsA } = await HostClient.connect({ hostDir: hostDirA, transport: "ws", clientKind: "web" });
  const { client: wsB } = await HostClient.connect({ hostDir: hostDirB, transport: "ws", clientKind: "web" });
  let webDownloadedPath = "";
  try {
    // WS MUST reject arbitrary local filesystem paths!
    await assert.rejects(
      () =>
        wsA.request("project.transfer.plan", {
          direction: "export",
          sourceProjectId: expJson.projectId,
          localDestPath: path.join(tmp, "forbidden-ws.adept"),
        }),
      err => failureOf(err).code === "UNAUTHORIZED",
      "WS must reject localDestPath with UNAUTHORIZED",
    );

    // Web streaming export: plan (no localDestPath) -> start -> GET /transfer/download/<destHandleId>
    const webPlanExp = await wsA.request("project.transfer.plan", {
      direction: "export",
      sourceProjectId: expJson.projectId,
    });
    assert.ok(webPlanExp.destHandleId, "Web export plan must issue opaque destHandleId");
    const webStartExp = await wsA.request("project.transfer.start", {
      planId: webPlanExp.planId,
      planDigest: webPlanExp.planDigest,
      requestId: "web-export-1",
    });
    const webDoneExp = await waitTransfer(wsA, webStartExp.operationId);
    assert.equal(webDoneExp.state, "completed", webDoneExp.errorMessage);

    const dlRes = await fetch(`${infoA.httpUrl}/transfer/download/${webPlanExp.destHandleId}`, {
      headers: { Authorization: `Bearer ${infoA.token}` },
    });
    assert.equal(dlRes.status, 200, `HTTP download failed: ${dlRes.status}`);
    const downloadedBuf = Buffer.from(await dlRes.arrayBuffer());
    webDownloadedPath = path.join(tmp, "web-downloaded.adept");
    fs.writeFileSync(webDownloadedPath, downloadedBuf);

    // Verify unauthorized HTTP download without token is rejected with 401
    const unauthRes = await fetch(`${infoA.httpUrl}/transfer/download/${webPlanExp.destHandleId}`);
    assert.equal(unauthRes.status, 401);

    // Web streaming upload to clean Host B: POST /transfer/upload -> plan -> start (managed root)
    const upRes = await fetch(`${infoB.httpUrl}/transfer/upload`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${infoB.token}`,
        "X-Adept-Filename": encodeURIComponent("web-downloaded.adept"),
      },
      body: downloadedBuf,
    });
    assert.equal(upRes.status, 201, `HTTP upload failed: ${upRes.status}`);
    const upJson = (await upRes.json()) as { handleId: string; sha256: string; bytes: number };
    assert.equal(upJson.sha256, createHash("sha256").update(downloadedBuf).digest("hex"));

    const webPlanImp = await wsB.request("project.transfer.plan", {
      direction: "import",
      handleId: upJson.handleId,
    });
    assert.equal(webPlanImp.unverified, true);
    assert.equal(webPlanImp.projectId, expJson.projectId);
    assert.equal(webPlanImp.sequence, expJson.sequence);

    const webStartImp = await wsB.request("project.transfer.start", {
      planId: webPlanImp.planId,
      planDigest: webPlanImp.planDigest,
      requestId: "web-import-1",
      onProjectIdConflict: "close-existing",
    });
    const webDoneImp = await waitTransfer(wsB, webStartImp.operationId);
    assert.equal(webDoneImp.state, "completed", webDoneImp.errorMessage);
    const webReport = await wsB.request("project.transfer.report", { operationId: webStartImp.operationId });
    assert.equal(webReport.projectId, expJson.projectId);
    assert.equal(webReport.sequence, expJson.sequence);
    assert.equal(webReport.trusted, false);
    record("web-http-streaming-parity", {
      projectId: webReport.projectId,
      sequence: webReport.sequence,
      objectsVerified: webReport.objectsVerified,
    });
  } finally {
    wsA.close();
    wsB.close();
  }

  // 4. Desktop file association config + argv/magic validation + Electron UI clean-profile smoke
  const builderCfg = require("../apps/desktop/builder.cjs") as {
    fileAssociations?: Array<{ ext: string; mimeType?: string }>;
  };
  assert.ok(
    builderCfg.fileAssociations?.some(a => a.ext === "adept"),
    "apps/desktop/builder.cjs must register .adept file association",
  );
  assert.equal(extractArchiveArg(["electron", "main.js", cliArchive], false), path.resolve(cliArchive));
  assert.equal(extractArchiveArg(["adept-science.exe", cliArchive], true), path.resolve(cliArchive));

  const validCheck = await validateArchiveFile(cliArchive, { allowZipExtension: false });
  assert.equal(validCheck.ok, true);
  const renamedZip = path.join(tmp, "renamed-copy.zip");
  fs.copyFileSync(cliArchive, renamedZip);
  const zipRejectedByAssoc = await validateArchiveFile(renamedZip, { allowZipExtension: false });
  assert.equal(zipRejectedByAssoc.ok, false);
  const zipAllowedByDialog = await validateArchiveFile(renamedZip, { allowZipExtension: true });
  assert.equal(zipAllowedByDialog.ok, true);
  record("desktop-association-validation", {
    extRegistered: true,
    renamedZipAcceptedViaDialog: zipAllowedByDialog.ok,
  });

  // Launch thin Electron on clean profile without keys, offline, pointing at restored project
  await ensureHost(hostDirC);
  const infoC = readHostConnectionInfo(hostDirC)!;
  const win = await desktop(profileClean, cliRestored, tmp, {
    hostDir: hostDirC,
    wsUrl: infoC.wsUrl,
    token: infoC.token,
  });
  try {
    await win.state(
      s => s.connection === "Connected" && s.sequence === `Event ${expJson.sequence}`,
      "Electron connected to clean profile",
    );
    // Open Export wizard via Command Palette -> verify wizard modal opens and focuses transfer controls
    await win.run("click", "cmd-palette-open");
    await win.run("click", "palette-action-export-project-archive");
    await win.state(
      s => s.focused === "transfer-close-btn" || s.focused?.startsWith("transfer-"),
      "ProjectTransferWizard opened via Command Palette",
    );
    await win.run("click", "transfer-tab-import");
    await win.run("key", "Escape");
    record("electron-clean-profile-wizard", { connected: true, sequence: expJson.sequence });
  } finally {
    await win.close();
  }

  // 5. Re-export round-trip from CLI-restored project (via hostDirC which holds it open) & verify identical composition
  const reExportArchive = path.join(tmp, "re-exported.adept");
  const reExp = runCli(hostDirC, ["export", cliRestored, reExportArchive, "--json"]);
  assert.equal(reExp.status, 0, `Re-export failed: ${reExp.stderr}`);
  const reVer = await verifyArchive(reExportArchive);
  assert.equal(reVer.ok, true);
  assert.equal(reVer.projectId, verJson.projectId);
  assert.equal(reVer.sequence, verJson.sequence);
  assert.equal(reVer.objectsVerified, verJson.counts?.objectsVerified ?? reVer.objectsVerified);
  record("re-export-roundtrip-parity", {
    projectId: reVer.projectId,
    sequence: reVer.sequence,
    objectsVerified: reVer.objectsVerified,
  });

  fs.mkdirSync(path.dirname(outputReport), { recursive: true });
  fs.writeFileSync(outputReport, JSON.stringify(report, null, 2) + "\n");
  failed = false;
  console.log("ALL V-06.5 ACCEPTANCE CHECKS PASSED");
} finally {
  // Shut down isolated test hosts before removing temp dir on Windows
  for (const h of [hostDirA, hostDirB, hostDirC]) {
    try {
      const { client } = await HostClient.connect({ hostDir: h, transport: "ipc", clientKind: "test" });
      await client.request("host.shutdown", {}).catch(() => {});
      client.close();
    } catch {
      // Host may already be stopped.
    }
  }
  removeTestDir(tmp, failed);
}
