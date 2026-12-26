import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ensureHost, HostClient } from "../apps/server/src/index.ts";
import { isProcessAlive } from "../packages/execution/src/index.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const HOST_DAEMON = fileURLToPath(new URL("../apps/server/src/daemon.ts", import.meta.url));

function runCli(hostDir: string, root: string, command: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, command, root, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, ADEPT_HOST_DIR: hostDir },
    windowsHide: true,
  });
  assert.ok(r.status === 0 || r.status === 1, r.stderr);
  return { status: r.status, value: JSON.parse(r.status === 0 ? r.stdout : r.stderr) };
}

async function shutdownHost(hostDir: string) {
  try {
    const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
    await client.request("host.shutdown");
    client.close();
  } catch {}
}

test("client disconnect/reconnect, propagated process-tree cancellation, and uncertain attempt after daemon death [US-043][US-108]", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT V02 супервизор "));
  const hostDir = path.join(base, "host");
  const root = path.join(base, "project");
  fs.mkdirSync(root, { recursive: true });
  t.after(async () => {
    await shutdownHost(hostDir);
    await pause(150);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 80 });
  });

  // 1. Disconnect / reconnect across separate CLI invocations with exact offset log replay.
  fs.writeFileSync(
    path.join(root, "stream.py"),
    [
      "import sys, time",
      "for i in range(40):",
      "  sys.stdout.write(f'LINE-{i:04d}\\n')",
      "  sys.stdout.flush()",
      "  time.sleep(0.02)",
    ].join("\n") + "\n",
  );

  await ensureHost(hostDir);
  const started = runCli(
    hostDir,
    root,
    "run",
    JSON.stringify({
      attemptId: "stream-1",
      requestId: "req-stream-1",
      entrypointPath: "stream.py",
      runtime: "python",
      grant: { timeoutMs: 20_000 },
    }),
  );
  assert.equal(started.status, 0, JSON.stringify(started));

  // Reconnect repeatedly via fresh CLI processes and accumulate exact output by byteOffset.
  let offset = 0;
  let fullText = "";
  const deadline = Date.now() + 20_000;
  let finalStatus: any = null;
  while (Date.now() < deadline) {
    const page = runCli(hostDir, root, "run-logs", "stream-1", "stdout", String(offset), "128");
    assert.equal(page.status, 0);
    fullText += page.value.text;
    offset = page.value.nextOffset;
    const st = runCli(hostDir, root, "run-status", "stream-1");
    assert.equal(st.status, 0);
    finalStatus = st.value;
    if (finalStatus.lifecycle === "completed" && offset >= finalStatus.stdoutBytes) break;
    await pause(40);
  }
  assert.equal(finalStatus?.lifecycle, "completed", JSON.stringify(finalStatus));
  const lines = fullText.trim().split(/\r?\n/);
  assert.equal(lines.length, 40);
  for (let i = 0; i < 40; i++) assert.equal(lines[i], `LINE-${String(i).padStart(4, "0")}`);

  // 2. Propagated process-tree cancellation (root -> child -> grandchild).
  fs.writeFileSync(
    path.join(root, "tree.py"),
    [
      "import os, subprocess, sys, time",
      "mode = sys.argv[1] if len(sys.argv) > 1 else 'root'",
      "if mode == 'root':",
      "  print(f'ROOT_PID={os.getpid()}', flush=True)",
      "  c = subprocess.Popen([sys.executable, __file__, 'child'])",
      "  print(f'CHILD_PID={c.pid}', flush=True)",
      "  time.sleep(60)",
      "elif mode == 'child':",
      "  g = subprocess.Popen([sys.executable, __file__, 'grand'])",
      "  print(f'GRAND_PID={g.pid}', flush=True)",
      "  time.sleep(60)",
      "else:",
      "  time.sleep(60)",
    ].join("\n") + "\n",
  );

  const treeStart = runCli(
    hostDir,
    root,
    "run",
    JSON.stringify({
      attemptId: "tree-cancel",
      requestId: "req-tree-cancel",
      entrypointPath: "tree.py",
      runtime: "python",
      grant: { timeoutMs: 30_000 },
    }),
  );
  assert.equal(treeStart.status, 0, JSON.stringify(treeStart));

  // Wait until root, child, and grandchild PIDs are reported in stdout.
  let pids = { root: 0, child: 0, grand: 0 };
  const pidDeadline = Date.now() + 15_000;
  while (Date.now() < pidDeadline) {
    const log = runCli(hostDir, root, "run-logs", "tree-cancel", "stdout", "0", "4096").value.text as string;
    const mR = log.match(/ROOT_PID=(\d+)/);
    const mC = log.match(/CHILD_PID=(\d+)/);
    const mG = log.match(/GRAND_PID=(\d+)/);
    if (mR && mC && mG) {
      pids = { root: Number(mR[1]), child: Number(mC[1]), grand: Number(mG[1]) };
      break;
    }
    await pause(50);
  }
  assert.ok(pids.root > 0 && pids.child > 0 && pids.grand > 0, JSON.stringify(pids));
  const hostPid = Number(treeStart.value.pid);
  const pidNamespaced = treeStart.value.sandbox?.driver === "bwrap";
  assert.ok(hostPid > 0 && isProcessAlive(hostPid), "host supervisor PID should be alive");
  if (!pidNamespaced) {
    assert.ok(isProcessAlive(pids.root) && isProcessAlive(pids.child) && isProcessAlive(pids.grand));
  }

  const cancelled = runCli(hostDir, root, "run-cancel", "tree-cancel");
  assert.equal(cancelled.status, 0, JSON.stringify(cancelled));
  assert.equal(cancelled.value.lifecycle, "cancelled");

  // Confirm host sandbox process (and all 3 descendants on non-PID-namespaced OSes) exited and staging removed.
  const deadDeadline = Date.now() + 5000;
  while (
    Date.now() < deadDeadline &&
    (isProcessAlive(hostPid) ||
      (!pidNamespaced && (isProcessAlive(pids.root) || isProcessAlive(pids.child) || isProcessAlive(pids.grand))))
  ) {
    await pause(40);
  }
  assert.equal(isProcessAlive(hostPid), false, "host sandbox process survived cancel");
  if (!pidNamespaced) {
    assert.equal(isProcessAlive(pids.root), false, "root survived cancel");
    assert.equal(isProcessAlive(pids.child), false, "child survived cancel");
    assert.equal(isProcessAlive(pids.grand), false, "grandchild survived cancel");
  }
  assert.equal(fs.existsSync(path.join(root, ".adept", "runtime", "attempts", "tree-cancel", "in")), false);

  // 3. Uncertain attempt after daemon crash is reconciled to 'unknown' and NEVER silently relaunched.
  await shutdownHost(hostDir);
  await pause(150);

  // Start a foreground host daemon process so we can terminate it abruptly mid-attempt.
  const daemon = spawn(process.execPath, [HOST_DAEMON, hostDir], {
    stdio: "ignore",
    windowsHide: true,
  });
  const daemonDead = once(daemon, "exit");
  for (let i = 0; i < 100; i++) {
    try {
      const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
      const ping = await client.request("host.ping");
      client.close();
      if (ping.pid === daemon.pid) break;
    } catch {
      await pause(30);
    }
  }

  fs.writeFileSync(path.join(root, "sleep.py"), "import time\nprint('STARTED', flush=True)\ntime.sleep(30)\n");
  const inflight = runCli(
    hostDir,
    root,
    "run",
    JSON.stringify({
      attemptId: "uncertain-1",
      requestId: "req-uncertain-1",
      entrypointPath: "sleep.py",
      runtime: "python",
      grant: { timeoutMs: 30_000 },
    }),
  );
  assert.equal(inflight.status, 0);
  await pause(250);

  // Kill daemon abruptly while attempt is in flight.
  daemon.kill("SIGKILL");
  await daemonDead;
  await pause(150);

  // Restart service via ensureHost -> reconcile marks uncertain-1 as 'unknown'.
  await ensureHost(hostDir);
  const reconciled = runCli(hostDir, root, "run-status", "uncertain-1");
  assert.equal(reconciled.status, 0);
  assert.equal(reconciled.value.lifecycle, "unknown");

  // Re-submitting the same attemptId MUST fail with ATTEMPT_UNCERTAIN (never silently relaunched).
  const retrySame = runCli(
    hostDir,
    root,
    "run",
    JSON.stringify({
      attemptId: "uncertain-1",
      requestId: "req-uncertain-1-retry",
      entrypointPath: "sleep.py",
      runtime: "python",
      grant: { timeoutMs: 10_000 },
    }),
  );
  assert.equal(retrySame.status, 1);
  assert.equal(retrySame.value.code, "ATTEMPT_UNCERTAIN");

  // Explicit retry with a brand-new attemptId succeeds cleanly.
  fs.writeFileSync(path.join(root, "sleep.py"), "print('EXPLICIT_RETRY_OK')\n");
  const retryNew = runCli(
    hostDir,
    root,
    "run",
    JSON.stringify({
      attemptId: "uncertain-2",
      requestId: "req-uncertain-2",
      entrypointPath: "sleep.py",
      runtime: "python",
      grant: { timeoutMs: 15_000 },
    }),
  );
  assert.equal(retryNew.status, 0);
  const retryDeadline = Date.now() + 15_000;
  let st2 = runCli(hostDir, root, "run-status", "uncertain-2").value;
  while (st2.lifecycle === "running" && Date.now() < retryDeadline) {
    await pause(40);
    st2 = runCli(hostDir, root, "run-status", "uncertain-2").value;
  }
  assert.equal(st2.lifecycle, "completed");
  assert.match(runCli(hostDir, root, "run-logs", "uncertain-2", "stdout", "0", "4096").value.text, /EXPLICIT_RETRY_OK/);

  // Verify full store integrity.
  const verify = runCli(hostDir, root, "verify");
  assert.equal(verify.status, 0);
  assert.equal(verify.value.ok, true);
});
