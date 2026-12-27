import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { HostClient, readHostConnectionInfo } from "../apps/server/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";

test("clean-room packaged host-daemon runs outside repo on Cyrillic+spaces path with OS sandbox, multi-file Python, notebook, and SymPy/Pint", async t => {
  const distDaemon = path.resolve("dist/host-daemon.mjs");
  if (!fs.existsSync(distDaemon)) {
    execFileSync(process.execPath, [path.resolve("scripts/build.mjs")], {
      stdio: "inherit",
      windowsHide: true,
    });
  }
  assert.ok(fs.existsSync(distDaemon), "dist/host-daemon.mjs must exist after build");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT чистая комната "));
  const hostDir = path.join(tmp, "host");
  const projectDir = path.join(tmp, "живой проект 1");
  fs.mkdirSync(hostDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  // Multi-file frozen Python script importing a sibling helper module from the frozen input dir.
  fs.writeFileSync(path.join(projectDir, "helper_mod.py"), "def compute_val(x):\n    return x * 6 + 7\n");
  fs.writeFileSync(
    path.join(projectDir, "main_calc.py"),
    "import helper_mod\nprint('MULTI_FILE_OK=' + str(helper_mod.compute_val(6)))\n",
  );

  // Spawn built host-daemon from os.tmpdir() — completely outside the git repository!
  const child = spawn(process.execPath, [distDaemon, hostDir], {
    cwd: os.tmpdir(),
    env: { ...process.env, ADEPT_HOST_DIR: hostDir },
    stdio: "ignore",
    windowsHide: true,
  });

  t.after(async () => {
    try {
      const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
      try {
        await client.request("host.shutdown");
      } finally {
        client.close();
      }
    } catch {}
    await pause(150);
    if (child.exitCode === null) child.kill();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  });

  // Wait for host-daemon to publish connection info.
  let ready = false;
  for (let i = 0; i < 120; i++) {
    try {
      readHostConnectionInfo(hostDir);
      ready = true;
      break;
    } catch {
      await pause(50);
    }
  }
  assert.ok(ready, "Clean-room dist/host-daemon.mjs failed to start");

  const { client } = await HostClient.connect({ hostDir, transport: "ws", clientKind: "test" });
  t.after(() => client.close());

  const opened = await client.request("host.projects.open", { root: projectDir });

  // 1. Verify OS sandbox probe works from outside repo!
  const sandbox = await client.request("exec.sandbox.probe", { projectId: opened.projectId });
  if (process.platform === "win32") {
    assert.notEqual(sandbox.driver, "none", "Windows clean-room daemon must find compiled adept-win-sandbox.exe");
  }

  // 2. Run multi-file Python script in sandbox (verifying PYTHONPATH=/work/in and non--I execution).
  // The flat form without `spec`, which the host accepts too, is not in the types: hence the explicit result type.
  await client.requestByName<RpcResult>("exec.run.start", {
    projectId: opened.projectId,
    requestId: "clean-room-req-1",
    attemptId: "clean-room-py-1",
    runtime: "python",
    entrypointPath: "main_calc.py",
    inputPaths: ["helper_mod.py"],
    grant: { requireOsSandbox: sandbox.driver !== "none" },
  });
  let status: any = null;
  for (let i = 0; i < 120; i++) {
    status = await client.request("exec.run.status", {
      projectId: opened.projectId,
      attemptId: "clean-room-py-1",
    });
    if (status?.terminal) break;
    await pause(100);
  }
  assert.equal(status?.terminal?.outcome, "completed", `Clean-room sandbox run failed: ${JSON.stringify(status)}`);
  const logs = await client.request("exec.run.logs", {
    projectId: opened.projectId,
    attemptId: "clean-room-py-1",
  });
  assert.match(logs.text, /MULTI_FILE_OK=43/);

  // 3. Verify project.notebook resolves relative to dist/app root without ENOENT!
  const notebook = await client.request("project.notebook");
  assert.ok(Array.isArray(notebook) && notebook.length > 0, "project.notebook must load in clean-room");

  // 4. Verify SymPy CAS + Pint SI work from clean-room daemon.
  const cas = await client.request("science.cas.verify", { mode: "oscillator", massKg: 1, stiffnessNm: 9 });
  assert.equal(cas.passed, true);
  const units = await client.request("science.units.check", { massKg: 1, stiffnessNm: 9, trajectoryUnit: "meter" });
  assert.equal(units.passed, true);

  // 5. Verify bundled dist/node_modules/node-pty works from clean-room os.tmpdir()!
  const term = await client.request("terminal.open", { projectId: opened.projectId, cols: 80, rows: 24 });
  assert.equal(term.backend, "node-pty");
  const tsub = await client.request("terminal.subscribe", { projectId: opened.projectId, terminalId: term.terminalId });
  let termOut = String(tsub.buffer ?? "");
  client.onStream(tsub.streamId, ev => {
    termOut += String((ev.payload as any)?.data ?? "");
  });
  await client.request("terminal.input", {
    projectId: opened.projectId,
    terminalId: term.terminalId,
    data: "echo CLEAN_ROOM_PTY_OK\r",
  });
  for (let i = 0; i < 120 && !termOut.includes("CLEAN_ROOM_PTY_OK"); i++) {
    await pause(50);
  }
  assert.match(termOut, /CLEAN_ROOM_PTY_OK/);
  await client.request("terminal.close", { projectId: opened.projectId, terminalId: term.terminalId });
});
