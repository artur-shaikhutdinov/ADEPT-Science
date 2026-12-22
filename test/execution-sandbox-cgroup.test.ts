// SEC-06 Linux tests: runs that really hit the cgroup v2 memory and task caps of the systemd user scope.
// Skipped with the reason when the probe reports the caps as degraded, unless ADEPT_REQUIRE_CGROUP_LIMITS=1
// (set in CI on ubuntu-latest), which turns the skip into a failure.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Project } from "../packages/storage/src/index.ts";
import {
  probeSandbox,
  resolveRuntime,
  runSandboxedScriptOnce,
  ScriptSupervisor,
  threadPoolSize,
} from "../packages/execution/src/index.ts";

function cgroupReady(t: TestContext): boolean {
  if (process.platform !== "linux") {
    t.skip("Linux only");
    return false;
  }
  const report = probeSandbox();
  const missing = ["mem-limit", "proc-limit"].filter(c => !report.enforcedControls.includes(c as never));
  if (!missing.length) return true;
  const why = "cgroup caps not enforced on this host: " + JSON.stringify(report.degradedControls);
  if (process.env.ADEPT_REQUIRE_CGROUP_LIMITS === "1") assert.fail(why);
  t.skip(why);
  return false;
}

async function waitTerminal(sup: ScriptSupervisor, id: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let st = sup.status(id);
  while (
    (st.lifecycle === "running" || st.lifecycle === "requested" || st.lifecycle === "cancelling") &&
    Date.now() < deadline
  ) {
    await new Promise(r => setTimeout(r, 30));
    st = sup.status(id);
  }
  return st;
}

function setup(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec06-"));
  const ws = path.join(base, "project");
  fs.mkdirSync(ws, { recursive: true });
  const project = new Project(ws);
  const sup = new ScriptSupervisor(project, ws);
  t.after(() => {
    project.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  let n = 0;
  const run = async (
    source: string,
    grant: Record<string, unknown>,
    runtime: "python" | "node" = "python",
    args: string[] = [],
  ) => {
    const id = `sec06-${n++}`;
    const file = `${id}.${runtime === "node" ? "mjs" : "py"}`;
    fs.writeFileSync(path.join(ws, file), source);
    sup.start({ attemptId: id, requestId: "req-" + id, entrypointPath: file, runtime, args, grant });
    const st = await waitTerminal(sup, id);
    const stateFile = path.join(project.dir, "runtime", "attempts", id, "state.json");
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as { scopeUnit?: string };
    return {
      st,
      terminal: st.terminal!,
      stdout: sup.logs(id, "stdout", 0, 1 << 20).text,
      stderr: sup.logs(id, "stderr", 0, 1 << 20).text,
      scopeUnit: state.scopeUnit,
    };
  };
  return { sup, project, run };
}

// The host may run without XDG_RUNTIME_DIR (CI); systemctl then needs logind's runtime dir, as the sandbox uses it.
const systemctlEnv = {
  ...process.env,
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`,
};

function scopeDir(unit: string): string | null {
  const res = spawnSync("systemctl", ["--user", "show", "-p", "ControlGroup", "--value", unit], {
    encoding: "utf8",
    env: systemctlEnv,
  });
  assert.equal(res.status, 0, "systemctl --user show " + unit + ": " + res.stderr);
  const cg = (res.stdout || "").trim();
  return cg ? "/sys/fs/cgroup" + cg : null;
}

async function assertScopeGone(unit: string | undefined) {
  assert.ok(unit, "the attempt records its scope unit");
  const deadline = Date.now() + 3000;
  for (;;) {
    const dir = scopeDir(unit);
    const procs =
      dir && fs.existsSync(dir + "/cgroup.procs") ? fs.readFileSync(dir + "/cgroup.procs", "utf8").trim() : "";
    if (!procs) return;
    if (Date.now() > deadline) assert.fail(`processes left in ${unit}: ${procs}`);
    await new Promise(r => setTimeout(r, 50));
  }
}

const hasSwap = () => {
  try {
    return fs.readFileSync("/proc/swaps", "utf8").trim().split("\n").length > 1;
  } catch {
    return false;
  }
};

const HOG = [
  "import sys",
  "blocks = []",
  "for i in range(32):",
  "    blocks.append(bytearray(16 << 20))",
  "    print('MiB', (i + 1) * 16, flush=True)",
  "print('survived', flush=True)",
].join("\n");

test("SEC-06: a run over maxMemoryMiB is OOM-killed as a whole and reported as mem-limit", async t => {
  if (!cgroupReady(t)) return;
  const { run } = setup(t);
  const r = await run(HOG + "\n", { maxMemoryMiB: 64, timeoutMs: 20_000 });
  assert.equal(r.terminal.outcome, "failed", JSON.stringify(r.terminal));
  assert.equal(r.terminal.limitExceeded, "mem-limit", r.terminal.reason);
  assert.equal(r.terminal.signal, "SIGKILL");
  assert.match(r.terminal.reason, /maxMemoryMiB=64, (cgroup oom_kill=\d+|systemd Result=oom-kill)/);
  assert.ok(!r.stdout.includes("survived"), r.stdout);
  assert.doesNotMatch(r.stderr, /Running (scope )?as unit/, "the scope-started line is not part of the run's stderr");
  await assertScopeGone(r.scopeUnit);
  // Swap is off inside the scope: with swap on the host the 512 MiB would otherwise fit in RAM + swap.
  t.diagnostic("host swap present: " + hasSwap());
});

test("SEC-06: memory used by a child process counts, and the whole tree is killed", async t => {
  if (!cgroupReady(t)) return;
  const { run } = setup(t);
  const source = [
    "import subprocess, sys, time",
    "hog = " + JSON.stringify(HOG),
    "child = subprocess.Popen([sys.executable, '-c', hog])",
    "child.wait()",
    "print('parent saw child exit', child.returncode, flush=True)",
    "time.sleep(5)",
    "print('parent finished', flush=True)",
  ].join("\n");
  const r = await run(source + "\n", { maxMemoryMiB: 64, timeoutMs: 20_000 });
  assert.equal(r.terminal.limitExceeded, "mem-limit", JSON.stringify(r.terminal));
  assert.ok(!r.stdout.includes("parent finished"), "the parent dies with the child (memory.oom.group): " + r.stdout);
  await assertScopeGone(r.scopeUnit);
});

test("SEC-06: allocation fits in RAM plus swap but not in MemoryMax: still killed (swap is capped at 0)", async t => {
  if (!cgroupReady(t)) return;
  if (!hasSwap()) {
    t.skip("no swap on this host; the plain OOM test covers the cap");
    return;
  }
  const { run } = setup(t);
  // Touch pages slowly so that, without MemorySwapMax=0, reclaim would push them to swap instead of OOM-killing.
  const source = [
    "import time",
    "blocks = []",
    "for i in range(24):",
    "    b = bytearray(8 << 20)",
    "    for j in range(0, len(b), 4096): b[j] = 1",
    "    blocks.append(b)",
    "    time.sleep(0.02)",
    "print('survived', flush=True)",
  ].join("\n");
  const r = await run(source + "\n", { maxMemoryMiB: 96, timeoutMs: 30_000 });
  assert.equal(r.terminal.limitExceeded, "mem-limit", JSON.stringify(r.terminal));
  assert.ok(!r.stdout.includes("survived"));
});

const FORK_LOOP = [
  "import os, sys, time",
  "n = 0",
  "try:",
  "    while n < 10000:",
  "        if os.fork() == 0:",
  "            time.sleep(30)",
  "            os._exit(0)",
  "        n += 1",
  "except OSError as e:",
  "    print('forks', n, 'errno', e.errno, flush=True)",
  "    sys.exit(3)",
  "print('forks', n, 'no error', flush=True)",
].join("\n");

test("SEC-06: a fork loop stops at maxProcesses and is reported as proc-limit", async t => {
  if (!cgroupReady(t)) return;
  const { run } = setup(t);
  const r = await run(FORK_LOOP + "\n", { maxProcesses: 8, timeoutMs: 20_000 });
  // TasksMax = maxProcesses + 2 (bwrap); the Python main thread is one of the 8.
  assert.match(r.stdout, /^forks 7 errno 11$/m, r.stdout);
  assert.equal(r.terminal.outcome, "failed");
  assert.equal(r.terminal.exitCode, 3);
  assert.equal(r.terminal.limitExceeded, "proc-limit", r.terminal.reason);
  assert.match(
    r.terminal.reason,
    /proc-limit \(process\/thread cap \(maxProcesses=8\) was reached \d+ times?; exited with status 3\)/,
  );
  await assertScopeGone(r.scopeUnit);
});

test("SEC-06: a clean exit after hitting the process cap stays completed with a warning", async t => {
  if (!cgroupReady(t)) return;
  const { run } = setup(t);
  const source = [
    "import os, time",
    "made = 0",
    "for i in range(20):",
    "    try:",
    "        if os.fork() == 0:",
    "            time.sleep(1)",
    "            os._exit(0)",
    "        made += 1",
    "    except OSError:",
    "        pass",
    "print('made', made, flush=True)",
  ].join("\n");
  const r = await run(source + "\n", { maxProcesses: 4, timeoutMs: 20_000 });
  assert.match(r.stdout, /^made 3$/m);
  assert.equal(r.terminal.outcome, "completed", JSON.stringify(r.terminal));
  assert.equal(r.terminal.limitExceeded, undefined);
  assert.match(
    r.terminal.reason,
    /^Exited cleanly; process\/thread cap \(maxProcesses=4\) was reached \d+ times?, results may be degraded$/,
  );
});

test("SEC-06: a shell fork bomb is held at the cap and ended by the timeout with nothing left behind", async t => {
  if (!cgroupReady(t)) return;
  const { run } = setup(t);
  const source = "import subprocess\nsubprocess.run(['/bin/bash', '-c', 'b(){ b|b& }; b; sleep 60'])\n";
  const started = Date.now();
  const r = await run(source, { maxProcesses: 32, timeoutMs: 3000 });
  assert.equal(r.terminal.limitExceeded, "timeout", JSON.stringify(r.terminal));
  assert.match(
    r.terminal.reason,
    /^Resource limit exceeded: timeout; process\/thread cap \(maxProcesses=32\) was reached/,
  );
  assert.ok(Date.now() - started < 15_000, "the host stays responsive");
  await assertScopeGone(r.scopeUnit);
});

test("SEC-06: normal runs are unaffected and see the thread-pool variables", async t => {
  if (!cgroupReady(t)) return;
  const { run } = setup(t);
  const py = [
    "import json, os",
    "keys = ['OPENBLAS_NUM_THREADS', 'OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'NUMEXPR_MAX_THREADS']",
    "out = {k: os.environ.get(k) for k in keys}",
    "try:",
    "    import numpy as np",
    "    a = np.ones((800, 800))",
    "    out['matmul'] = float((a @ a).sum())",
    "except ImportError:",
    "    out['matmul'] = None",
    "print(json.dumps(out))",
  ].join("\n");
  const r = await run(py + "\n", {});
  assert.equal(r.terminal.outcome, "completed", JSON.stringify(r.terminal) + r.stderr);
  assert.equal(r.terminal.reason, "Exited cleanly");
  const out = JSON.parse(r.stdout.trim());
  const want = String(threadPoolSize(64));
  for (const k of ["OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_MAX_THREADS"]) {
    assert.equal(out[k], want, k);
  }
  if (out.matmul === null) t.diagnostic("numpy not installed for " + resolveRuntime("python").exe);
  else assert.equal(out.matmul, 800 ** 3);

  const node = await run("console.log(JSON.stringify({ ok: true, v: process.version }));\n", {}, "node");
  assert.equal(node.terminal.outcome, "completed", JSON.stringify(node.terminal) + node.stderr);
  assert.equal(JSON.parse(node.stdout.trim()).ok, true);

  const required = await run("print('ok')\n", { requiredControls: ["mem-limit", "proc-limit"] });
  assert.equal(required.terminal.outcome, "completed", JSON.stringify(required.terminal));
});

test("SEC-06: cancel stops the scope", async t => {
  if (!cgroupReady(t)) return;
  const { sup, project } = setup(t);
  const ws = project.root;
  fs.writeFileSync(path.join(ws, "sleep.py"), "import os, time\nos.fork()\nos.fork()\ntime.sleep(60)\n");
  sup.start({ attemptId: "cancel", requestId: "req-cancel", entrypointPath: "sleep.py", runtime: "python" });
  await new Promise(r => setTimeout(r, 800));
  const st = await sup.cancel("cancel");
  assert.equal(st.lifecycle, "cancelled");
  const state = JSON.parse(
    fs.readFileSync(path.join(project.dir, "runtime", "attempts", "cancel", "state.json"), "utf8"),
  ) as { scopeUnit?: string };
  await assertScopeGone(state.scopeUnit);
});

test("SEC-06: the one-shot runner reports a memory cap hit", async t => {
  if (!cgroupReady(t)) return;
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec06-runner-"));
  t.after(() => fs.rmSync(staging, { recursive: true, force: true }));
  const res = await runSandboxedScriptOnce({
    runtime: "python",
    source: HOG + "\n",
    inputJson: {},
    stagingRoot: staging,
    grant: { maxMemoryMiB: 64 },
  });
  assert.equal(res.limitExceeded, "mem-limit", JSON.stringify({ ...res, stdout: "", stderr: res.stderr.toString() }));
  assert.equal(res.signal, "SIGKILL");
  assert.match(res.resourceNote ?? "", /mem-limit/);
});
