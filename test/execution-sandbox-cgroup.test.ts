// @story US-073, US-126
// SEC-06 Linux tests: runs that really hit the cgroup v2 memory and task caps of the systemd user scope.
// Skipped with the reason when the probe reports the caps as degraded, unless ADEPT_REQUIRE_CGROUP_LIMITS=1
// (set in CI on ubuntu-latest), which turns the skip into a failure.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { ServiceError } from "../packages/contracts/src/index.ts";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import {
  loadRunKey,
  probeSandbox,
  resetLinuxProbeCache,
  resolveRuntime,
  runSandboxedScriptOnce,
  ScriptSupervisor,
  threadPoolSize,
} from "../packages/execution/src/index.ts";
import { ADEPT_SCOPE_SLICE, runSliceName, scopeUnitName } from "../packages/execution/src/resource-scope.ts";
import { leaveState } from "./run-state.ts";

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
    afterStart: () => void = () => {},
  ) => {
    const id = `sec06-${n++}`;
    const file = `${id}.${runtime === "node" ? "mjs" : "py"}`;
    fs.writeFileSync(path.join(ws, file), source);
    sup.start({ attemptId: id, requestId: "req-" + id, entrypointPath: file, runtime, args, grant });
    afterStart();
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

const sleepSync = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Blocks the event loop the way a second start() does, well past the run time of a one-line script. */
const blockEventLoop = () => sleepSync(600);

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
    if (!procs) break;
    if (Date.now() > deadline) assert.fail(`processes left in ${unit}: ${procs}`);
    await new Promise(r => setTimeout(r, 50));
  }
  await assertRunSliceGone(unit);
}

async function assertRunSliceGone(unit: string) {
  const slice = runSliceName(unit);
  assert.ok(slice);
  const parent = scopeDir(ADEPT_SCOPE_SLICE);
  await waitFor(`${slice} to be removed`, () => !parent || !fs.existsSync(`${parent}/${slice}`));
}

/** Processes still in a scope, read from its cgroup (empty when the cgroup is gone). */
function scopeProcs(dir: string): string {
  try {
    return fs.readFileSync(dir + "/cgroup.procs", "utf8").trim();
  } catch {
    return "";
  }
}

async function waitFor<T>(what: string, get: () => T | null | undefined | false | "", timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = get();
    if (v) return v;
    if (Date.now() > deadline) assert.fail("timed out waiting for " + what);
    await new Promise(r => setTimeout(r, 20));
  }
}

/** Puts `script` in front of a systemd tool for this test; `$REAL` in it is the real one. */
function wrapTool(t: TestContext, tool: "systemd-run" | "systemctl", script: string) {
  const real = spawnSync("which", [tool], { encoding: "utf8" }).stdout.trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec06-bin-"));
  fs.writeFileSync(path.join(dir, tool), `#!/bin/bash\nREAL=${real}\n${script}\n`, { mode: 0o755 });
  setPath(t, dir + ":" + process.env.PATH);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
}

/**
 * Puts another bwrap first on PATH, outside the system directories, and returns the command lines it was given. It runs
 * `before` and then the real one.
 */
function bwrapElsewhere(t: TestContext, before = ":") {
  const real = spawnSync("which", ["bwrap"], { encoding: "utf8" }).stdout.trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec06-bwrap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "calls");
  const script = `#!/bin/sh\necho "$*" >> ${log}\n${before}\nexec ${real} "$@"\n`;
  fs.writeFileSync(path.join(dir, "bwrap"), script, { mode: 0o755 });
  setPath(t, dir + ":" + process.env.PATH);
  return () => fs.readFileSync(log, "utf8").split("\n");
}

function setPath(t: TestContext, value: string) {
  const prev = process.env.PATH;
  process.env.PATH = value;
  resetLinuxProbeCache();
  t.after(() => {
    process.env.PATH = prev;
    resetLinuxProbeCache();
  });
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
  assert.match(r.terminal.reason, /maxMemoryMiB=64, cgroup oom=[1-9]\d*, oom_kill=\d+\)$/);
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

test("SEC-06: an OOM is recorded as mem-limit when the scope and systemd's record are gone before the host looks", async t => {
  if (!cgroupReady(t)) return;
  // systemd 254 has no MemoryPeak, and 255 loses it when it removes the cgroup; do the same on every version.
  wrapTool(t, "systemctl", '"$REAL" "$@" | grep -v "^MemoryPeak="; exit "${PIPESTATUS[0]}"');
  const { sup, project } = setup(t);
  fs.writeFileSync(
    path.join(project.root, "hog.py"),
    ["import time", "print('up', flush=True)", "time.sleep(0.3)", HOG].join("\n") + "\n",
  );
  const spec = { attemptId: "gone", requestId: "req-gone", entrypointPath: "hog.py", runtime: "python" as const };
  sup.start({ ...spec, grant: { maxMemoryMiB: 64 } });
  await waitFor("the payload", () => sup.logs("gone").text.includes("up"));
  const state = path.join(project.dir, "runtime", "attempts", "gone", "state.json");
  const unit = (JSON.parse(fs.readFileSync(state, "utf8")) as { scopeUnit: string }).scopeUnit;
  const dir = scopeDir(unit)!;
  assert.ok(scopeProcs(dir), "the payload is running");
  // Nothing in this process runs until the OOM is over and systemd has removed the scope with its counters.
  const deadline = Date.now() + 10_000;
  while (fs.existsSync(dir) && Date.now() < deadline) sleepSync(20);
  assert.ok(!fs.existsSync(dir), "the scope's cgroup is gone");
  sleepSync(200);
  assert.equal(sup.status("gone").lifecycle, "running", "the host has not looked yet");
  const st = await waitTerminal(sup, "gone");
  assert.equal(st.terminal?.limitExceeded, "mem-limit", JSON.stringify(st.terminal));
  await assertRunSliceGone(unit);
});

/** Starts the run's scope (not the probe's) with another OOMPolicy, which decides who gets killed, and by whom. */
function wrapOomPolicy(t: TestContext, policy: "stop" | "continue") {
  const swap = `"\${@/#OOMPolicy=*/OOMPolicy=${policy}}"`;
  wrapTool(t, "systemd-run", `[[ "$*" == *adept-probe* ]] && exec "$REAL" "$@"\nexec "$REAL" ${swap}`);
}

/** Its child is OOM-killed; the main process ignores SIGTERM and would go on for 10 s. */
const STUBBORN = (hog: string) =>
  [
    "import signal, subprocess, sys, time",
    "signal.signal(signal.SIGTERM, signal.SIG_IGN)",
    "subprocess.Popen(['setsid', 'sleep', '10'])",
    `r = subprocess.run([sys.executable, '-c', ${JSON.stringify(hog)}])`,
    "print('child', r.returncode, flush=True)",
    "time.sleep(10)",
    "print('late', flush=True)",
  ].join("\n") + "\n";

// On an OOM event systemd sends SIGTERM to the scope. If that reaches bwrap before the kernel's group kill (seen in
// about 6% of runs on systemd 255), the child ends by SIGTERM. OOMPolicy=stop leaves out the group kill, so that the
// SIGTERM always comes first.
test("SEC-06: an OOM that ends in systemd's SIGTERM is mem-limit, and nothing outlives the SIGTERM", async t => {
  if (!cgroupReady(t)) return;
  wrapOomPolicy(t, "stop");
  const { run } = setup(t);
  const t0 = Date.now();
  const r = await run(STUBBORN(HOG), { maxMemoryMiB: 64, timeoutMs: 20_000 });
  assert.equal(r.terminal.signal, "SIGTERM", JSON.stringify(r.terminal));
  assert.equal(r.terminal.limitExceeded, "mem-limit", r.terminal.reason);
  assert.ok(Date.now() - t0 < 8000, "the whole run ends, not only bwrap");
  assert.ok(!r.stdout.includes("late"), r.stdout);
  await assertScopeGone(r.scopeUnit);
});

test("SEC-06: an OOM that bwrap reports as exit status 137 is mem-limit; the same status without an OOM is not", async t => {
  if (!cgroupReady(t)) return;
  // Only the payload is killed, so bwrap lives to report it.
  wrapOomPolicy(t, "continue");
  const { run } = setup(t);
  const r = await run(HOG + "\n", { maxMemoryMiB: 64, timeoutMs: 20_000 });
  assert.equal(r.terminal.exitCode, 137, JSON.stringify(r.terminal));
  assert.equal(r.terminal.limitExceeded, "mem-limit", r.terminal.reason);

  const own = await run("import os\nos.kill(os.getpid(), 9)\n", {});
  assert.equal(own.terminal.exitCode, 137, JSON.stringify(own.terminal));
  assert.equal(own.terminal.limitExceeded, undefined);
  assert.equal(own.terminal.reason, "Exited with status 137");
});

test("SEC-06: an OOM kill from outside the run's cap is never mem-limit, by SIGKILL or by SIGTERM", async t => {
  if (!cgroupReady(t)) return;
  if (process.env.ADEPT_REQUIRE_CGROUP_LIMITS !== "1") {
    t.skip("limits app-adept.slice, which real runs of this user share; set ADEPT_REQUIRE_CGROUP_LIMITS=1 to run it");
    return;
  }
  const systemctl = (...args: string[]) =>
    spawnSync("systemctl", ["--user", ...args], { encoding: "utf8", env: systemctlEnv });
  t.after(() => systemctl("revert", ADEPT_SCOPE_SLICE));
  // Stands in for a host-wide OOM. Far above what the other suites' runs use, so the victim is always this run.
  const set = systemctl("set-property", "--runtime", ADEPT_SCOPE_SLICE, "MemoryMax=1G");
  assert.equal(set.status, 0, set.stderr);
  const hog = "blocks = []\nfor i in range(96): blocks.append(bytearray(16 << 20))\nprint('survived', flush=True)";
  const { run } = setup(t);
  const grant = { maxMemoryMiB: 4096, timeoutMs: 20_000 };
  const check = (r: Awaited<ReturnType<typeof run>>) => {
    assert.equal(r.terminal.outcome, "failed", JSON.stringify(r.terminal));
    assert.equal(r.terminal.limitExceeded, undefined);
    assert.match(r.terminal.reason, /^Terminated by an OOM kill, but the run did not reach its own memory cap/);
    assert.ok(!r.stdout.includes("survived"));
  };
  check(await run(hog + "\n", grant));
  wrapOomPolicy(t, "stop");
  const r = await run(STUBBORN(hog), grant);
  assert.equal(r.terminal.signal, "SIGTERM", JSON.stringify(r.terminal));
  check(r);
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
  // pids.events disappears with the cgroup, and systemd keeps no record of it: stay long enough for the host to read it.
  "    time.sleep(0.5)",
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
    "time.sleep(0.5)",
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

// A signal right after the start can hit bwrap while it sets up the sandbox and leave a process in a session of its own,
// which holds the output pipes open. With this, bwrap always leaves one for a script named stray.py.
const LEAVE_STRAY = 'case "$*" in *stray.py*) /usr/bin/setsid /bin/sleep 20 & ;; esac';

test("SEC-06: cancel also stops a process that left bwrap's process group", async t => {
  if (!cgroupReady(t)) return;
  bwrapElsewhere(t, LEAVE_STRAY);
  const { sup, project } = setup(t);
  fs.writeFileSync(path.join(project.root, "stray.py"), "import time\nprint('up', flush=True)\ntime.sleep(60)\n");
  sup.start({ attemptId: "stray", requestId: "req-stray", entrypointPath: "stray.py", runtime: "python" });
  await waitFor("the script to start", () => sup.logs("stray").text.includes("up"));
  const st = await sup.cancel("stray");
  assert.equal(st.lifecycle, "cancelled");
  const stateFile = path.join(project.dir, "runtime", "attempts", "stray", "state.json");
  await assertScopeGone((JSON.parse(fs.readFileSync(stateFile, "utf8")) as { scopeUnit?: string }).scopeUnit);
});

test("SEC-06: a run starts the bwrap from PATH that the probe checked, with and without the caps", async t => {
  if (!cgroupReady(t)) return;
  const calls = bwrapElsewhere(t);
  const { run } = setup(t);
  const payloads = () => calls().filter(c => c.includes("/work/in/")).length;
  const capped = await run("print('ok')\n", {});
  assert.equal(capped.terminal.outcome, "completed", JSON.stringify(capped.terminal));
  assert.equal(payloads(), 1, "bwrap in the scope");

  // Without systemd-run the caps are degraded and the host starts bwrap itself.
  wrapTool(t, "systemd-run", "exit 1");
  const plain = await run("print('ok')\n", {});
  assert.equal(plain.terminal.outcome, "completed", JSON.stringify(plain.terminal));
  assert.equal(plain.scopeUnit, undefined);
  assert.equal(payloads(), 2, "bwrap without a scope");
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
  assert.match(res.resourceNote ?? "", /mem-limit/);
});

test("SEC-06: the timeout of the one-shot runner also stops a process that left bwrap's process group", async t => {
  if (!cgroupReady(t)) return;
  bwrapElsewhere(t, LEAVE_STRAY);
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec06-runner-"));
  t.after(() => fs.rmSync(staging, { recursive: true, force: true }));
  const started = Date.now();
  const res = await runSandboxedScriptOnce({
    runtime: "python",
    source: "import time\ntime.sleep(60)\n",
    inputJson: {},
    stagingRoot: staging,
    entrypointName: "stray.py",
    grant: { timeoutMs: 1000 },
  });
  assert.equal(res.timedOut, true);
  // The stray process lives for 20 s.
  assert.ok(Date.now() - started < 12_000, `took ${Date.now() - started} ms`);
});

// Forks past any cap up to 200, waits for the host to read pids.events, then prints a value and exits 0.
const CAP_THEN_VALUE = [
  "import json, os, time",
  "for i in range(200):",
  "    try:",
  "        if os.fork() == 0:",
  "            time.sleep(5)",
  "            os._exit(0)",
  "    except OSError:",
  "        pass",
  "time.sleep(0.5)",
  "print(json.dumps({'value': 90}))",
].join("\n");

test("SEC-06: the one-shot runner keeps the process-cap warning on a clean exit", async t => {
  if (!cgroupReady(t)) return;
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec06-runner-"));
  t.after(() => fs.rmSync(staging, { recursive: true, force: true }));
  const res = await runSandboxedScriptOnce({
    runtime: "python",
    source: CAP_THEN_VALUE + "\n",
    inputJson: {},
    stagingRoot: staging,
    grant: { maxProcesses: 4 },
  });
  assert.equal(res.exitCode, 0, res.stderr.toString());
  assert.equal(res.limitExceeded, undefined);
  assert.equal(res.resourceFailed, undefined);
  assert.match(res.resourceNote ?? "", /maxProcesses=4\) was reached \d+ times?, results may be degraded/);
});

test("SEC-06: rerun-verify keeps the process-cap warning in its details", async t => {
  if (!cgroupReady(t)) return;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec06-rerun-"));
  const root = path.join(base, "project");
  fs.mkdirSync(root);
  const p = new Project(root);
  const env = p.json({ runtime: "python" });
  const target = p.json({ x: 1 });
  const source = p.put(Buffer.from(CAP_THEN_VALUE + "\n", "utf8"));
  const artifact = p.put(Buffer.from('{"value":90}\n', "utf8"));
  p.commit({ requestId: "t", type: "BindingTargetChanged", data: { bindingId: "demo.cap", target } });
  p.commit({
    requestId: "s",
    type: "RunRequested",
    data: { attempt: "CAP", bindingId: "demo.cap", target, source, environment: env },
  });
  p.finishV2("f", {
    schema: 2,
    attempt: { attemptId: "CAP", inputRevision: target, source, environment: env },
    bindingId: "demo.cap",
    sourceDigest: source,
    environmentDigest: env,
    inputDigests: { target },
    primaryArtifactId: "val",
    artifacts: [
      {
        artifactSchemaVersion: 2,
        artifactId: "val",
        kind: "quantity",
        unit: "1",
        label: "v",
        digest: artifact,
        packaged: true,
        value: 90,
      },
    ],
    checks: [],
    execution: {
      engineId: "adept.script.python",
      engineVersion: "3",
      entrypoint: "entrypoint.py",
      sourceDigest: source,
      environmentDigest: env,
    },
    reproducibility: {
      criterion: "numerical",
      conditions: ["deterministic_local"],
      atol: 1e-6,
      rtol: 1e-6,
      seeds: {},
      knownNondeterminism: [],
      environmentDigest: env,
    },
  });
  p.close();
  const hostDir = path.join(base, "host");
  const host = new HostServer(hostDir);
  await host.listen();
  t.after(async () => {
    await host.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  try {
    const opened = await client.request("host.projects.open", { root });
    const res = await client.request("project.rerunVerify", { attemptId: "CAP" }, { projectId: opened.projectId });
    assert.equal(res.passed, true, res.details);
    assert.match(res.details, /; sandbox: process\/thread cap \(maxProcesses=64\) was reached \d+ times?, results may/);
  } finally {
    client.close();
  }
});

test("SEC-06: `$` in arguments and environment values reaches the payload unchanged", async t => {
  if (!cgroupReady(t)) return;
  const values = ["$x", "${HOME}", "$$", "a${PATH}b", "$PATH", "%n %%", "", "end"];
  process.env.ADEPT_SEC06_DOLLAR = "$x ${HOME} $$";
  process.env.ADEPT_SEC06_WORD = "$unset_word";
  t.after(() => {
    delete process.env.ADEPT_SEC06_DOLLAR;
    delete process.env.ADEPT_SEC06_WORD;
  });
  const { run } = setup(t);
  const source = [
    "import json, os, sys",
    "env = [os.environ.get('ADEPT_SEC06_DOLLAR'), os.environ.get('ADEPT_SEC06_WORD')]",
    "print(json.dumps({'args': sys.argv[1:], 'env': env}))",
  ].join("\n");
  const r = await run(source + "\n", { allowEnv: ["ADEPT_SEC06_DOLLAR", "ADEPT_SEC06_WORD"] }, "python", values);
  assert.equal(r.terminal.outcome, "completed", JSON.stringify(r.terminal) + r.stderr);
  assert.equal(r.stderr, "", "no systemd-run output in the run's stderr");
  assert.deepEqual(JSON.parse(r.stdout), { args: values, env: ["$x ${HOME} $$", "$unset_word"] });
});

test("SEC-06: environment values and arguments stay out of the unit and the systemd journal", async t => {
  if (!cgroupReady(t)) return;
  const secret = "sec06-secret-" + Math.random().toString(36).slice(2);
  process.env.ADEPT_SEC06_SECRET = secret;
  t.after(() => delete process.env.ADEPT_SEC06_SECRET);
  const { sup, project } = setup(t);
  fs.writeFileSync(path.join(project.root, "s.py"), "import time\nprint('up', flush=True)\ntime.sleep(1.5)\n");
  sup.start({
    attemptId: "quiet",
    requestId: "req-quiet",
    entrypointPath: "s.py",
    runtime: "python",
    args: ["arg-" + secret],
    grant: { allowEnv: ["ADEPT_SEC06_SECRET"] },
  });
  await waitFor("the payload", () => sup.logs("quiet").text.includes("up"));
  const state = path.join(project.dir, "runtime", "attempts", "quiet", "state.json");
  const unit = (JSON.parse(fs.readFileSync(state, "utf8")) as { scopeUnit: string }).scopeUnit;
  const show = spawnSync("systemctl", ["--user", "show", unit], { encoding: "utf8", env: systemctlEnv }).stdout;
  assert.match(show, /^Description=ADEPT attempt quiet$/m);
  assert.ok(!show.includes(secret), "unit properties");
  const unitFile = `${systemctlEnv.XDG_RUNTIME_DIR}/systemd/transient/${unit}`;
  if (fs.existsSync(unitFile)) assert.ok(!fs.readFileSync(unitFile, "utf8").includes(secret), "transient unit file");
  assert.equal((await waitTerminal(sup, "quiet")).lifecycle, "completed");
  const log = spawnSync("journalctl", ["--user", "--no-pager", "-o", "json", "--since", "-2min"], {
    encoding: "utf8",
    env: systemctlEnv,
    maxBuffer: 1 << 28,
  });
  if (log.status === 0) assert.ok(!log.stdout.includes(secret), "user journal");
  t.diagnostic(`user journal checked: ${log.status === 0 && log.stdout.includes(unit)}`);
});

test("SEC-06: the payload sees no host environment in PID 1, no cgroup tree and no user bus", async t => {
  if (!cgroupReady(t)) return;
  const { run } = setup(t);
  const bus = `/run/user/${process.getuid?.()}`;
  const source = [
    "import json, os",
    "print(json.dumps({",
    "    'pid1': open('/proc/1/environ').read(),",
    "    'bus_env': [k for k in os.environ if k in ('XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'INVOCATION_ID')],",
    `    'paths': [p for p in ['/sys/fs/cgroup', '/run/user', '${bus}', '/run/systemd', '/run/dbus'] if os.path.exists(p)],`,
    "    'fds': [f for f in range(3, 20) if os.path.exists('/proc/self/fd/%d' % f)],",
    "}))",
  ].join("\n");
  const r = await run(source + "\n", {});
  assert.equal(r.terminal.outcome, "completed", JSON.stringify(r.terminal) + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { pid1: "", bus_env: [], paths: [], fds: [] });
});

test("SEC-06: network loopback runs under the scope and reaches a host port", async t => {
  if (!cgroupReady(t)) return;
  const { run } = setup(t);
  const server = net.createServer(s => s.end("hello\n"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as net.AddressInfo).port;
  const source = `import socket\nprint(socket.create_connection(("127.0.0.1", ${port}), 5).recv(16).decode().strip())\n`;
  const r = await run(source, { network: "loopback" });
  assert.equal(r.terminal.outcome, "completed", JSON.stringify(r.terminal) + r.stderr);
  assert.equal(r.stdout.trim(), "hello");
  const enforced = r.terminal.sandbox!.enforcedControls;
  assert.ok(enforced.includes("mem-limit") && enforced.includes("proc-limit"));
  assert.ok(!enforced.includes("net-deny"));
  assert.ok(r.scopeUnit);
});

test("SEC-06: a short run is not failed when the host is busy while it starts", async t => {
  if (!cgroupReady(t)) return;
  const { run } = setup(t);
  const r = await run("print('ok')\n", {}, "python", [], blockEventLoop);
  assert.equal(r.terminal.outcome, "completed", JSON.stringify(r.terminal));
  assert.equal(r.stdout, "ok\n");
  assert.ok(r.terminal.sandbox!.enforcedControls.includes("mem-limit"));
});

test("SEC-06: a scope without the requested limits never starts the payload and is not reported as enforced", async t => {
  if (!cgroupReady(t)) return;
  // The probe passes, then the run's TasksMax is lost (as after a change of controller delegation).
  wrapTool(
    t,
    "systemd-run",
    'if [[ "$*" != *adept-probe* ]]; then a=("${@/#TasksMax=*/TasksMax=infinity}"); exec "$REAL" "${a[@]}"; fi\nexec "$REAL" "$@"',
  );
  const { run } = setup(t);
  // The host is busy long enough for a payload that did not wait for it to run.
  const r = await run("print('ran')\n", {}, "python", [], blockEventLoop);
  assert.equal(r.terminal.outcome, "failed", JSON.stringify(r.terminal));
  assert.match(r.terminal.reason, /resource scope failed: resource limits not applied: .*pids\.max=max/);
  assert.equal(r.terminal.limitExceeded, undefined);
  assert.equal(r.stdout, "", "the payload never ran");
  assert.ok(!r.terminal.sandbox!.enforcedControls.some(c => c === "mem-limit" || c === "proc-limit"));
  assert.deepEqual(
    r.terminal.sandbox!.degradedControls.map(d => d.control),
    ["mem-limit", "proc-limit"],
  );
  await assertScopeGone(r.scopeUnit);

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec06-runner-"));
  t.after(() => fs.rmSync(staging, { recursive: true, force: true }));
  const once = await runSandboxedScriptOnce({
    runtime: "python",
    source: "print(1)\n",
    inputJson: {},
    stagingRoot: staging,
  });
  assert.equal(once.resourceFailed, true);
  assert.equal(once.stdout.length, 0);
  assert.ok(!once.sandbox.enforcedControls.includes("mem-limit"));
});

test("SEC-06: a systemd-run that fails after the probe fails the run and reports the caps as degraded", async t => {
  if (!cgroupReady(t)) return;
  wrapTool(
    t,
    "systemd-run",
    '[[ "$*" == *adept-probe* ]] && exec "$REAL" "$@"\necho "Failed to connect to bus" >&2; exit 1',
  );
  const { run } = setup(t);
  const r = await run("print('ran')\n", {});
  assert.equal(r.terminal.outcome, "failed");
  assert.match(r.terminal.reason, /resource scope could not be created .*status 1/);
  assert.match(r.stderr, /Failed to connect to bus/);
  assert.equal(r.stdout, "");
  assert.ok(!r.terminal.sandbox!.enforcedControls.includes("proc-limit"));
});

test("SEC-06: requiredControls refuses to start, and journals nothing, when the caps are degraded", async t => {
  if (!cgroupReady(t)) return;
  // A PATH with everything the sandbox uses except systemd-run.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec06-path-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  for (const tool of ["bwrap", "prlimit", "which", "systemctl"]) {
    const real = spawnSync("which", [tool], { encoding: "utf8" }).stdout.trim();
    if (real) fs.symlinkSync(real, path.join(bin, tool));
  }
  setPath(t, bin);
  const { sup, project, run } = setup(t);
  assert.match(
    probeSandbox().degradedControls.find(d => d.control === "mem-limit")?.reason ?? "",
    /systemd-run not found/,
  );
  fs.writeFileSync(path.join(project.root, "r.mjs"), "console.log('ran')\n");
  const spec = { requestId: "req-need", entrypointPath: "r.mjs", runtime: "node" as const };
  assert.throws(
    () => sup.start({ ...spec, attemptId: "need", grant: { requiredControls: ["mem-limit"] } }),
    (e: unknown) =>
      e instanceof ServiceError && e.failure.code === "SANDBOX_DENIED" && /not enforced: mem-limit$/.test(e.message),
  );
  assert.equal(project.jobs.has("need"), false);
  // Without the requirement the same host runs it and says that the caps are missing.
  const r = await run("console.log('ran')\n", {}, "node");
  assert.equal(r.terminal.outcome, "completed", JSON.stringify(r.terminal) + r.stderr);
  assert.ok(r.terminal.sandbox!.degradedControls.some(d => d.control === "mem-limit"));
  assert.equal(r.scopeUnit, undefined);
});

test("SEC-06: a cancel that arrives after an OOM kill changes neither the outcome nor signals the old PID", async t => {
  if (!cgroupReady(t)) return;
  const { sup, project } = setup(t);
  fs.writeFileSync(path.join(project.root, "hog.py"), HOG + "\n");
  const { pid } = sup.start({
    attemptId: "late",
    requestId: "req-late",
    entrypointPath: "hog.py",
    runtime: "python",
    grant: { maxMemoryMiB: 64 },
  });
  const child = (sup as unknown as { active: Map<string, { child: ChildProcess }> }).active.get("late")!.child;
  const kills = t.mock.method(process, "kill");
  let cancelled: Promise<unknown> | undefined;
  // Runs right after the supervisor's own close handler.
  child.once("close", () => {
    kills.mock.resetCalls();
    cancelled = sup.cancel("late");
  });
  const st = await waitTerminal(sup, "late");
  await cancelled;
  assert.ok(cancelled);
  assert.equal(st.terminal?.outcome, "failed", JSON.stringify(st.terminal));
  assert.equal(st.terminal?.limitExceeded, "mem-limit");
  assert.deepEqual(
    kills.mock.calls.filter(c => Math.abs(Number(c.arguments[0])) === pid && c.arguments[1] !== 0),
    [],
  );
});

test("SEC-06: the payload dies with a killed host, and the restarted host records the attempt as unknown", async t => {
  if (!cgroupReady(t)) return;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec06-kill-"));
  let host: ChildProcess | undefined;
  let project: Project | undefined;
  t.after(() => {
    host?.kill("SIGKILL");
    project?.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const ws = path.join(base, "project");
  fs.mkdirSync(ws);
  fs.writeFileSync(path.join(ws, "s.py"), "import os, time\nos.fork()\nprint('up', flush=True)\ntime.sleep(60)\n");
  const url = (p: string) => JSON.stringify(pathToFileURL(path.resolve(p)).href);
  const hostFile = path.join(base, "host.mjs");
  const keyFile = path.join(base, "run.key");
  fs.writeFileSync(
    hostFile,
    [
      `import { Project } from ${url("packages/storage/src/index.ts")};`,
      `import { loadRunKey, ScriptSupervisor } from ${url("packages/execution/src/index.ts")};`,
      `const ws = ${JSON.stringify(ws)};`,
      `const sup = new ScriptSupervisor(new Project(ws), ws, loadRunKey(${JSON.stringify(keyFile)}));`,
      "sup.start({ attemptId: 'orphan', requestId: 'r', entrypointPath: 's.py', runtime: 'python' });",
      "setInterval(() => sup.logs('orphan').text.includes('up') && console.log('up'), 50);",
    ].join("\n"),
  );
  host = spawn(process.execPath, [hostFile], { stdio: ["ignore", "pipe", "inherit"] });
  await once(host.stdout!, "data");
  const state = path.join(ws, ".adept", "runtime", "attempts", "orphan", "state.json");
  const unit = (JSON.parse(fs.readFileSync(state, "utf8")) as { scopeUnit: string }).scopeUnit;
  const dir = scopeDir(unit)!;
  assert.ok(scopeProcs(dir), "the payload is running");
  const t0 = Date.now();
  const exited = once(host, "exit");
  host.kill("SIGKILL");
  await waitFor("the scope to empty", () => !scopeProcs(dir), 3000);
  t.diagnostic(`scope empty ${Date.now() - t0} ms after the host was killed`);

  // The payload dies with the host's main thread; the kernel closes the host's files, and with them the project lock,
  // only when its last thread is gone. Opening the project in between fails with "database is locked".
  await exited;
  project = new Project(ws);
  const sup = new ScriptSupervisor(project, ws, loadRunKey(keyFile));
  assert.deepEqual(sup.reconcile(), ["orphan"]);
  assert.equal(sup.status("orphan").lifecycle, "unknown");
  await assertRunSliceGone(unit);
});

test("SEC-06: reconcile ends a scope that is still running, by its unit name", async t => {
  if (!cgroupReady(t)) return;
  const { sup, project } = setup(t);
  const unit = scopeUnitName("left");
  const left = spawn(
    "systemd-run",
    ["--user", "--scope", `--slice=${runSliceName(unit)}`, `--unit=${unit}`, "sleep", "60"],
    { stdio: "ignore", env: systemctlEnv },
  );
  t.after(() => left.kill("SIGKILL"));
  const dir = await waitFor("the scope", () => {
    const d = scopeDir(unit);
    return d && scopeProcs(d) ? d : null;
  });
  const target = project.json({ x: 1 });
  project.commit({
    requestId: "left",
    type: "RunRequested",
    data: { attempt: "left", target, source: project.put(Buffer.from("pass\n")), environment: target },
  });
  // pid 0: only the unit name can lead reconcile to the processes.
  const sandbox = probeSandbox();
  leaveState(project, { attemptId: "left", pid: 0, state: "running", startedAt: "", sandbox, scopeUnit: unit });
  assert.deepEqual(sup.reconcile(), ["left"]);
  await waitFor("the scope to empty", () => !scopeProcs(dir), 3000);
  await assertRunSliceGone(unit);
  assert.equal(sup.status("left").lifecycle, "unknown");
});
