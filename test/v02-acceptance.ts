import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ensureHost, HostClient } from "../apps/server/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { probeSandbox } from "../packages/execution/src/index.ts";
import { digest } from "../packages/contracts/src/index.ts";
import { WatchedProcess } from "./watched-process.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const HOST_DAEMON = fileURLToPath(new URL("../apps/server/src/daemon.ts", import.meta.url));

const base = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT V02 приемка "));
const hostDir = path.join(base, "host");
const root = path.join(base, "project");
fs.mkdirSync(root, { recursive: true });

function cli(projectRoot: string, command: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, command, projectRoot, ...args], {
    encoding: "utf8",
    timeout: 35_000,
    env: { ...process.env, ADEPT_HOST_DIR: hostDir },
    windowsHide: true,
  });
  assert.ok(r.status === 0 || r.status === 1, r.stderr);
  return { status: r.status, value: JSON.parse(r.status === 0 ? r.stdout : r.stderr) };
}

async function shutdownHost() {
  try {
    const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
    await client.request("host.shutdown");
    client.close();
  } catch {}
}

const report = {
  sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  os: os.platform(),
  release: os.release(),
  arch: os.arch(),
  sandbox: probeSandbox(),
  scenarios: [] as Record<string, unknown>[],
};

const outPath = path.resolve("release/v02-sandbox.json");
const record = (entryObj: Record<string, unknown>) => {
  report.scenarios.push(entryObj);
  console.log(JSON.stringify(entryObj));
};

try {
  // Initialize git repo inside temporary workspace with a tracked solver.
  spawnSync("git", ["init", root], { windowsHide: true });
  spawnSync("git", ["-C", root, "config", "user.name", "ADEPT Qualification"], { windowsHide: true });
  spawnSync("git", ["-C", root, "config", "user.email", "qa@adept.science"], { windowsHide: true });
  fs.writeFileSync(path.join(root, "oscillator_run.py"), "print('BASE')\n");
  spawnSync("git", ["-C", root, "add", "oscillator_run.py"], { windowsHide: true });
  spawnSync("git", ["-C", root, "commit", "-m", "baseline"], { windowsHide: true });

  // 1. Dirty tracked script + untracked input frozen at launch, mutated immediately, then restored.
  const dirtyScript =
    [
      "import json, math, os, pathlib, time",
      "time.sleep(0.25)",
      "inp = json.loads((pathlib.Path(os.environ['ADEPT_INPUT_DIR']) / 'case.json').read_text(encoding='utf-8'))",
      "period = 2.0 * math.pi * math.sqrt(inp['massKg'] / inp['stiffnessNm'])",
      "out = {'period': period, 'stiffnessNm': inp['stiffnessNm']}",
      "(pathlib.Path(os.environ['ADEPT_OUTPUT_DIR']) / 'summary.json').write_text(json.dumps(out), encoding='utf-8')",
      "print(f'PERIOD={period:.12f}', flush=True)",
    ].join("\n") + "\n";
  const untrackedCase = JSON.stringify({ massKg: 1.0, stiffnessNm: 9.0 }) + "\n";
  fs.writeFileSync(path.join(root, "oscillator_run.py"), dirtyScript);
  fs.writeFileSync(path.join(root, "case.json"), untrackedCase);
  const srcDigest = digest(Buffer.from(dirtyScript));
  const inpDigest = digest(Buffer.from(untrackedCase));

  await ensureHost(hostDir);
  const probeResp = cli(root, "sandbox-probe");
  assert.equal(probeResp.status, 0);
  // Pre-existing git repos open untrusted (#53); trust this fixture so frozen snapshot captures git metadata even if OS git sandbox is unavailable.
  assert.equal(cli(root, "trust").status, 0);
  record({ scenario: "sandbox-probe", probe: probeResp.value });
  if (process.platform === "linux" && probeResp.value.driver === "none") {
    assert.fail(
      "Linux OS sandbox driver (bubblewrap / bwrap) is unavailable. " +
        "Install bubblewrap (e.g., `sudo apt-get install -y bubblewrap`) and on Ubuntu 24.04+ ensure unprivileged user namespaces are permitted (`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`). " +
        "probe.degradedControls=" +
        JSON.stringify(probeResp.value.degradedControls),
    );
  }

  const startFrozen = cli(
    root,
    "run",
    JSON.stringify({
      attemptId: "v02-frozen-1",
      requestId: "req-v02-frozen-1",
      entrypointPath: "oscillator_run.py",
      inputPaths: ["case.json"],
      runtime: "python",
      grant: { timeoutMs: 20_000 },
    }),
  );
  assert.equal(startFrozen.status, 0, JSON.stringify(startFrozen));
  assert.equal(startFrozen.value.snapshot.entrypoint.origin, "tracked-dirty");
  assert.equal(startFrozen.value.snapshot.inputs[0].origin, "untracked");

  // Mutate both working-tree files right after launch.
  fs.writeFileSync(path.join(root, "oscillator_run.py"), "print('OVERWRITTEN')\n");
  fs.writeFileSync(path.join(root, "case.json"), JSON.stringify({ massKg: 1.0, stiffnessNm: 999.0 }) + "\n");

  let stFrozen = cli(root, "run-status", "v02-frozen-1").value;
  for (let i = 0; i < 300 && stFrozen.lifecycle === "running"; i++) {
    await pause(40);
    stFrozen = cli(root, "run-status", "v02-frozen-1").value;
  }
  assert.equal(stFrozen.lifecycle, "completed", JSON.stringify(stFrozen));
  const frozenLog = cli(root, "run-logs", "v02-frozen-1", "stdout", "0", "4096").value.text as string;
  assert.ok(frozenLog.includes(`PERIOD=${((2 * Math.PI) / 3).toFixed(12)}`), frozenLog);
  record({
    scenario: "dirty-source-and-untracked-input-freeze",
    sourceDigest: srcDigest,
    inputDigest: inpDigest,
    recordedSource: stFrozen.snapshot.entrypoint.digest,
    recordedInput: stFrozen.snapshot.inputs[0].digest,
    lifecycle: stFrozen.lifecycle,
  });

  // 2. Tree cancellation (root + child + grandchild).
  fs.writeFileSync(
    path.join(root, "cancel_tree.py"),
    [
      "import os, subprocess, sys, time",
      "role = sys.argv[1] if len(sys.argv) > 1 else 'root'",
      "if role == 'root':",
      "  print(f'R={os.getpid()}', flush=True)",
      "  c = subprocess.Popen([sys.executable, __file__, 'child'])",
      "  print(f'C={c.pid}', flush=True)",
      "  time.sleep(60)",
      "elif role == 'child':",
      "  g = subprocess.Popen([sys.executable, __file__, 'grand'])",
      "  print(f'G={g.pid}', flush=True)",
      "  time.sleep(60)",
      "else:",
      "  time.sleep(60)",
    ].join("\n") + "\n",
  );
  const cancelStart = cli(
    root,
    "run",
    JSON.stringify({
      attemptId: "v02-cancel-1",
      requestId: "req-v02-cancel-1",
      entrypointPath: "cancel_tree.py",
      runtime: "python",
      grant: { timeoutMs: 30_000 },
    }),
  );
  assert.equal(cancelStart.status, 0);
  const hostCancelPid = Number(cancelStart.value.pid);
  const pidNamespaced = cancelStart.value.sandbox?.driver === "bwrap";
  let pR = 0,
    pC = 0,
    pG = 0;
  for (let i = 0; i < 200; i++) {
    const txt = cli(root, "run-logs", "v02-cancel-1", "stdout", "0", "4096").value.text as string;
    const mR = txt.match(/R=(\d+)/),
      mC = txt.match(/C=(\d+)/),
      mG = txt.match(/G=(\d+)/);
    if (mR && mC && mG) {
      pR = Number(mR[1]);
      pC = Number(mC[1]);
      pG = Number(mG[1]);
      break;
    }
    await pause(40);
  }
  assert.ok(pR && pC && pG);
  // In a PID namespace the reported IDs are not IDs of this system.
  const tree = [hostCancelPid, ...(pidNamespaced ? [] : [pR, pC, pG])].map(pid => new WatchedProcess(pid));
  const cancelRes = cli(root, "run-cancel", "v02-cancel-1");
  assert.equal(cancelRes.status, 0);
  assert.equal(cancelRes.value.lifecycle, "cancelled");
  await pause(200);
  assert.deepEqual(
    tree.map(p => p.runs),
    tree.map(() => false),
  );
  record({
    scenario: "process-tree-cancellation",
    hostPid: hostCancelPid,
    pidNamespaced,
    reportedPids: [pR, pC, pG],
    lifecycle: cancelRes.value.lifecycle,
  });

  // 3. Uncertain attempt after abrupt service termination.
  await shutdownHost();
  await pause(150);
  const daemon = spawn(process.execPath, [HOST_DAEMON, hostDir], { stdio: "ignore", windowsHide: true });
  const daemonExited = once(daemon, "exit");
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
  fs.writeFileSync(path.join(root, "inflight.py"), "import time\ntime.sleep(30)\n");
  assert.equal(
    cli(
      root,
      "run",
      JSON.stringify({
        attemptId: "v02-uncertain-1",
        requestId: "req-v02-uncertain-1",
        entrypointPath: "inflight.py",
        runtime: "python",
        grant: { timeoutMs: 30_000 },
      }),
    ).status,
    0,
  );
  await pause(250);
  daemon.kill("SIGKILL");
  await daemonExited;
  await pause(150);

  await ensureHost(hostDir);
  const unk = cli(root, "run-status", "v02-uncertain-1");
  assert.equal(unk.value.lifecycle, "unknown");
  const blockedRetry = cli(
    root,
    "run",
    JSON.stringify({
      attemptId: "v02-uncertain-1",
      requestId: "req-v02-uncertain-retry",
      entrypointPath: "inflight.py",
      runtime: "python",
    }),
  );
  assert.equal(blockedRetry.status, 1);
  assert.equal(blockedRetry.value.code, "ATTEMPT_UNCERTAIN");
  record({
    scenario: "uncertain-attempt-no-silent-relaunch",
    lifecycle: unk.value.lifecycle,
    retryCode: blockedRetry.value.code,
  });

  // 4. Export, restore into clean folder, verify hashes and CAS-backed logs.
  const archive = path.join(base, "v02-export.json");
  const restored = path.join(base, "restored");
  assert.equal(cli(root, "export", archive).status, 0);
  Project.restore(archive, restored);
  const pRestored = new Project(restored);
  try {
    const v = pRestored.verify();
    assert.equal(v.ok, true);
    assert.equal(pRestored.bytes(srcDigest).toString(), dirtyScript);
    assert.equal(pRestored.bytes(inpDigest).toString(), untrackedCase);
    record({ scenario: "export-restore-verify", objectsVerified: v.objectsVerified, sequence: v.sequence });
  } finally {
    pRestored.close();
  }
} finally {
  await shutdownHost();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
  await pause(150);
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 80 });
}
