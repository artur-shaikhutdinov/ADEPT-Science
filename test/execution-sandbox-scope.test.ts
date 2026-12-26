// SEC-06 unit tests: Linux resource scope probe, spawn arguments, cgroup monitor, outcome classifier,
// requiredControls and thread-pool variables. Runs on every OS: pure logic with injected dependencies, plus one
// refused start through the platform's own sandbox.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeSandboxGrant, ServiceError, type SandboxReport } from "../packages/contracts/src/index.ts";
import {
  ADEPT_SCOPE_SLICE,
  classifyScopedExit,
  LINUX_WRAPPER_TASKS,
  isScopeStartedLine,
  probeResourceScope,
  reportForObservation,
  ResourceScopeMonitor,
  runSliceName,
  scopeLimits,
  scopeUnitName,
  type ResourceScopeSpec,
  type ScopeObservation,
  type ScopeProbeDeps,
} from "../packages/execution/src/resource-scope.ts";
import {
  buildLinuxSpawn,
  formatLinuxCheckReason,
  probeLinuxSandbox,
  type LinuxProbeDeps,
} from "../packages/execution/src/sandbox-linux.ts";
import { Project } from "../packages/storage/src/index.ts";
import { ScriptSupervisor } from "../packages/execution/src/supervisor.ts";
import { sandboxedRunError } from "../packages/execution/src/sandbox-runner.ts";
import {
  assertRequiredControls,
  buildScrubbedEnv,
  probeSandbox,
  THREAD_POOL_ENV,
  threadPoolSize,
} from "../packages/execution/src/sandbox.ts";

const SLICE = "/user.slice/user-1000.slice/user@1000.service/app.slice/" + ADEPT_SCOPE_SLICE;
const CLIENT_ENV = { PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: "/run/user/1000" };
const HOST = { sliceCgroup: SLICE, clientEnv: CLIENT_ENV, expandFlag: true };
// No XDG_RUNTIME_DIR / DBUS_SESSION_BUS_ADDRESS and no logind runtime dir either.
const NO_BUS: Partial<ScopeProbeDeps> = { env: {}, existsSync: p => !p.startsWith("/run/user/") };
// What systemd 259 prints on stderr before it execs the command (measured in WSL2 Ubuntu 26.04).
const VERBATIM = "$ADEPT_PROBE ${ADEPT_PROBE} $$";
const started = (unit: string) => `Running as unit: ${unit}; invocation ID: 9f2c3e46e01b434eb1db41d9405825c0\n`;

function unitFrom(args: string[]): string {
  const arg = args.find(a => a.startsWith("--unit="));
  assert.ok(arg, "systemd-run gets --unit=");
  return arg.slice("--unit=".length);
}

/** The cgroup in which systemd-run would put this unit. */
const cgroupOf = (unit: string) => `${SLICE}/${runSliceName(unit)}/${unit}`;

function fakeScopeDeps(over: Partial<ScopeProbeDeps> & { stdout?: (unit: string) => string } = {}): ScopeProbeDeps {
  const calls: string[][] = [];
  const stopped: string[][] = [];
  const deps: ScopeProbeDeps & { calls: string[][]; stopped: string[][] } = {
    calls,
    stopped,
    env: { XDG_RUNTIME_DIR: "/run/user/1000", PATH: "/usr/bin:/bin" },
    uid: 1000,
    existsSync: () => true,
    run: (command, args) => {
      if (command === "systemctl") {
        stopped.push(args);
        return { status: 0, stdout: "", stderr: "" };
      }
      calls.push([command, ...args]);
      const unit = unitFrom(args);
      const stdout = over.stdout ? over.stdout(unit) : `${VERBATIM}\n${cgroupOf(unit)}\n67108864\n0\n8\n1\n`;
      return { status: 0, stdout, stderr: started(unit) };
    },
    ...over,
  };
  return deps;
}

test("scope unit names are sanitised and unique", () => {
  assert.equal(scopeUnitName("run.1_a-b", "0011aabb"), "adept-run.1_a-b-0011aabb.scope");
  assert.equal(scopeUnitName("we ird/\u00e9:name", "00000000"), "adept-we-ird---name-00000000.scope");
  assert.equal(scopeUnitName("", "00000000"), "adept-attempt-00000000.scope");
  assert.equal(scopeUnitName("x".repeat(300), "00000000").length, "adept-".length + 64 + 1 + 8 + ".scope".length);
  assert.match(scopeUnitName("a"), /^adept-a-[0-9a-f]{8}\.scope$/);
  assert.notEqual(scopeUnitName("a"), scopeUnitName("a"));
  // One slice per run, directly below app-adept.slice: a dash in the suffix would nest it further.
  assert.equal(runSliceName("adept-run.1_a-b-0011aabb.scope"), "app-adept-0011aabb.slice");
  for (const bad of ["adept-a.scope", "ssh-0011aabb.scope", "adept-a-0011aabb.service", "adept-/-0011aabb.scope"]) {
    assert.equal(runSliceName(bad), null, bad);
  }
});

test("the scope-started line is recognised in the current and the older systemd format only", () => {
  const u = "adept-a-00000000.scope";
  assert.ok(isScopeStartedLine(`Running as unit: ${u}; invocation ID: 9f2c3e46e01b434eb1db41d9405825c0`, u));
  assert.ok(isScopeStartedLine(`Running scope as unit: ${u}`, u));
  assert.ok(!isScopeStartedLine(`Running as unit: ${u}x`, u));
  assert.ok(!isScopeStartedLine(`Running as unit: adept-b-00000000.scope; invocation ID: 1`, u));
  assert.ok(!isScopeStartedLine(`Failed to start transient scope unit: Unit ${u} already exists.`, u));
});

test("scope limits add the two bwrap tasks to maxProcesses and turn swap off", () => {
  assert.equal(LINUX_WRAPPER_TASKS, 2);
  assert.deepEqual(scopeLimits(1024, 64), { memoryMax: 1024 * 1024 * 1024, swapMax: 0, pidsMax: 66 });
});

test("probe enforces the caps only after reading the limits back from a real scope", () => {
  const deps = fakeScopeDeps() as ScopeProbeDeps & { calls: string[][]; stopped: string[][] };
  const res = probeResourceScope(deps);
  assert.deepEqual(res, { ok: true, host: HOST, reason: "" });
  const args = deps.calls[0];
  assert.equal(args[0], "systemd-run");
  for (const want of [
    "--user",
    "--scope",
    "--collect",
    `--slice=${runSliceName(unitFrom(args))}`,
    "MemoryMax=64M",
    "MemorySwapMax=0",
    "TasksMax=8",
    "OOMPolicy=kill",
    "--expand-environment=no",
    "--description=ADEPT sandbox probe",
  ]) {
    assert.ok(args.includes(want), "probe passes " + want);
  }
  assert.ok(!args.includes("--quiet"), "the scope-started line must stay on");
  assert.deepEqual(deps.stopped, [["--user", "--no-block", "stop", runSliceName(unitFrom(args))]]);
});

test("probe falls back without --expand-environment only when systemd-run rejects the option (before 254)", () => {
  const old = fakeScopeDeps() as ScopeProbeDeps & { calls: string[][] };
  const run = old.run;
  old.run = (c, a, env) =>
    a.includes("--expand-environment=no")
      ? { status: 1, stdout: "", stderr: "systemd-run: unrecognized option '--expand-environment=no'\n" }
      : run(c, a, env);
  const res = probeResourceScope(old);
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.host?.expandFlag, false);
  assert.equal(old.calls.length, 1);

  // Any other failure is not retried.
  let calls = 0;
  const broken = fakeScopeDeps({
    run: () => (calls++, { status: 1, stdout: "", stderr: "Failed to connect to bus: No medium found\n" }),
  });
  assert.equal(probeResourceScope(broken).ok, false);
  assert.equal(calls, 1);
});

test("probe accepts systemd-run's own warnings before the scope line (254-257 print one for `$`)", () => {
  const deps = fakeScopeDeps();
  const run = deps.run;
  deps.run = (c, a, env) => {
    const r = run(c, a, env);
    return { ...r, stderr: "Scope command line contains environment variable, which is not expanded.\n" + r.stderr };
  };
  const res = probeResourceScope(deps);
  assert.equal(res.ok, true, res.reason);
});

test("probe degrades with a precise reason", () => {
  const cases: [string, ScopeProbeDeps, RegExp][] = [
    ["no cgroup v2", fakeScopeDeps({ existsSync: () => false }), /cgroup v2 unified hierarchy is not mounted/],
    [
      "no user bus",
      fakeScopeDeps(NO_BUS),
      /XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS are unset and \/run\/user\/1000 has no user bus/,
    ],
    [
      "systemd-run missing",
      fakeScopeDeps({
        run: () => ({
          status: null,
          stdout: "",
          stderr: "",
          error: Object.assign(new Error("spawn systemd-run ENOENT"), { code: "ENOENT" }),
        }),
      }),
      /systemd-run not found/,
    ],
    [
      "old systemd",
      fakeScopeDeps({ run: () => ({ status: 1, stdout: "", stderr: "Unknown assignment: OOMPolicy=kill\n" }) }),
      /systemd user scope unavailable: Unknown assignment: OOMPolicy=kill/,
    ],
    [
      "no user manager",
      fakeScopeDeps({
        run: () => ({
          status: 1,
          stdout: "",
          stderr: "Failed to connect to user scope bus via local transport: No such file or directory\n",
        }),
      }),
      /Failed to connect to user scope bus/,
    ],
    [
      "scope not announced",
      fakeScopeDeps({
        run: (_command, args) => ({
          status: 0,
          stdout: `${VERBATIM}\n${cgroupOf(unitFrom(args))}\n67108864\n0\n8\n1\n`,
          stderr: "",
        }),
      }),
      /systemd-run did not announce the scope: no output on stderr/,
    ],
    [
      "pids not delegated",
      fakeScopeDeps({ stdout: unit => `${VERBATIM}\n${cgroupOf(unit)}\n67108864\n0\nmax\n1\n` }),
      /cgroup limits not applied .*67108864, 0, max, 1/,
    ],
    [
      "memory not delegated",
      fakeScopeDeps({ stdout: unit => `${VERBATIM}\n${cgroupOf(unit)}\n8\n` }),
      /cgroup limits not applied/,
    ],
    [
      "arguments expanded",
      fakeScopeDeps({ stdout: unit => ` $\n${cgroupOf(unit)}\n67108864\n0\n8\n1\n` }),
      /changes the command's arguments: got "\$"/,
    ],
    [
      "wrong slice",
      fakeScopeDeps({ stdout: unit => `${VERBATIM}\n/user.slice/other.slice/${unit}\n67108864\n0\n8\n1\n` }),
      /landed outside app-adept\.slice/,
    ],
  ];
  for (const [name, deps, re] of cases) {
    const res = probeResourceScope(deps);
    assert.equal(res.ok, false, name);
    assert.equal(res.host, null, name);
    assert.match(res.reason, re, name);
    assert.ok(res.reason.length <= 300, name);
  }
});

function linuxDeps(scope: ScopeProbeDeps, bwrapStatus = 0): LinuxProbeDeps {
  return {
    ...scope,
    check: () => ({ status: bwrapStatus, reason: "bwrap: setting up uid map: Permission denied" }),
    isExecutable: () => false,
  };
}

test("systemd-run finds a lingering user manager without XDG_RUNTIME_DIR, and only systemd-run gets it", () => {
  const calls: Record<string, string>[] = [];
  const deps = fakeScopeDeps({
    env: { PATH: "/usr/bin" },
    existsSync: p => p !== "/run/user/1001/bus",
    uid: 1001,
  });
  const run = deps.run;
  deps.run = (c, a, env) => (calls.push(env), run(c, a, env));
  const res = probeResourceScope(deps);
  assert.equal(res.ok, true, res.reason);
  assert.deepEqual(res.host?.clientEnv, { PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1001" });
  // systemd-run, then systemctl to remove the probe's slice.
  const env = { PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1001" };
  assert.deepEqual(calls, [env, env]);
  assert.equal(probeResourceScope(fakeScopeDeps({ ...NO_BUS, uid: null })).reason.includes("uid is unknown"), true);
});

test("Linux probe report moves mem-limit and proc-limit between enforced and degraded", () => {
  const ok = probeLinuxSandbox(linuxDeps(fakeScopeDeps()));
  assert.equal(ok.report.driver, "bwrap");
  assert.ok(ok.report.enforcedControls.includes("mem-limit"));
  assert.ok(ok.report.enforcedControls.includes("proc-limit"));
  assert.deepEqual(ok.report.degradedControls, []);
  assert.deepEqual(ok.scope, HOST);

  const degraded = probeLinuxSandbox(linuxDeps(fakeScopeDeps(NO_BUS)));
  assert.equal(degraded.scope, null);
  assert.ok(!degraded.report.enforcedControls.includes("mem-limit"));
  assert.ok(!degraded.report.enforcedControls.includes("proc-limit"));
  assert.deepEqual(
    degraded.report.degradedControls.map(d => d.control),
    ["mem-limit", "proc-limit"],
  );
  assert.match(
    degraded.report.degradedControls[0].reason,
    /^cgroup v2 memory cap unavailable: no systemd user manager/,
  );
  assert.match(degraded.report.degradedControls[1].reason, /^cgroup v2 pids cap unavailable: /);

  const noBwrap = probeLinuxSandbox(linuxDeps(fakeScopeDeps(), 1));
  assert.equal(noBwrap.report.driver, "none");
  assert.equal(noBwrap.scope, null);
  assert.ok(noBwrap.report.degradedControls.some(d => d.control === "mem-limit"));
});

test("Linux probe formats missing bubblewrap (ENOENT) into an actionable diagnostic", () => {
  const enoent = Object.assign(new Error("spawnSync bwrap ENOENT"), { code: "ENOENT" });
  for (const cmd of ["bwrap", "/usr/bin/bwrap"]) {
    const reason = formatLinuxCheckReason(cmd, { status: null, error: enoent, stderr: "" });
    assert.match(reason, /bubblewrap \(bwrap\) was not found on PATH/);
    assert.match(reason, /sudo apt-get install -y bubblewrap/);
    assert.ok(reason.length <= 300, reason);
  }
  assert.equal(
    formatLinuxCheckReason("bwrap", { status: 1, stderr: "  bwrap: permission denied \n" }),
    "bwrap: permission denied",
  );

  const probe = probeLinuxSandbox({
    ...fakeScopeDeps(),
    isExecutable: () => false,
    check: command => ({
      status: null,
      reason: formatLinuxCheckReason(command, { status: null, error: enoent, stderr: "" }),
    }),
  });
  assert.equal(probe.report.driver, "none");
  assert.equal(probe.scope, null);
  for (const item of probe.report.degradedControls) {
    assert.match(item.reason, /bubblewrap \(bwrap\) was not found on PATH/);
    assert.match(item.reason, /sudo apt-get install -y bubblewrap/);
  }
});

function spawnOpts(probe: SandboxReport, scope: typeof HOST | null) {
  return {
    runtimeExe: "/usr/bin/python3",
    runtimeArgs: ["-s"],
    entrypointLogical: "main.py",
    scriptArgs: ["/work/in/input.json", "$x", "${HOME}", "$$"],
    attemptIn: "/tmp/a/in",
    attemptOut: "/tmp/a/out",
    attemptTmp: "/tmp/a/tmp",
    grant: normalizeSandboxGrant({ maxMemoryMiB: 256, maxProcesses: 10 }),
    env: { LANG: "C.UTF-8", API_KEY: "s3cret-value" },
    probe,
    scope,
    bwrap: "/opt/tools/bin/bwrap",
    attemptTag: "att/1",
  };
}

test("buildLinuxSpawn wraps the unchanged bwrap command in a capped scope", () => {
  const probe = probeLinuxSandbox(linuxDeps(fakeScopeDeps())).report;
  const plain = buildLinuxSpawn(spawnOpts(probe, null));
  assert.equal(plain.command, "/opt/tools/bin/bwrap");
  assert.equal(plain.resourceScope, undefined);

  const capped = buildLinuxSpawn(spawnOpts(probe, HOST));
  assert.equal(capped.command, "systemd-run");
  assert.equal(capped.detached, true);
  const sep = capped.args.indexOf("--");
  const head = capped.args.slice(0, sep);
  for (const want of [
    "--user",
    "--scope",
    `--slice=app-adept-${unitFrom(head).slice(-14, -6)}.slice`,
    "MemoryMax=256M",
    "MemorySwapMax=0",
    "TasksMax=12",
    "OOMPolicy=kill",
    "--expand-environment=no",
    "--description=ADEPT attempt att-1",
  ]) {
    assert.ok(head.includes(want), "scope gets " + want);
  }
  assert.ok(!head.join(" ").includes("s3cret-value"), "no environment value reaches the unit's properties");
  // The gate waits for the host, then execs bwrap with an empty environment.
  const gate = capped.args.slice(sep + 1, sep + 5);
  assert.deepEqual(gate.slice(0, 2), ["/bin/sh", "-c"]);
  assert.equal(gate[2], 'IFS= read -r _ <&3 && exec env -i "$@" 3<&-');
  assert.equal(capped.args[sep + 5], "/opt/tools/bin/bwrap");
  assert.deepEqual(capped.args.slice(sep + 6), plain.args, "bwrap arguments are unchanged");
  const old = buildLinuxSpawn(spawnOpts(probe, { ...HOST, expandFlag: false }));
  assert.ok(!old.args.some(a => a.startsWith("--expand-environment")), "systemd before 254 rejects the option");
  const unit = unitFrom(head);
  assert.match(unit, /^adept-att-1-[0-9a-f]{8}\.scope$/);
  assert.deepEqual(capped.resourceScope, {
    unit,
    cgroupDir: "/sys/fs/cgroup" + cgroupOf(unit),
    sliceDir: `/sys/fs/cgroup${SLICE}/${runSliceName(unit)}`,
    expect: { memoryMax: 256 * 1024 * 1024, swapMax: 0, pidsMax: 12 },
    maxMemoryMiB: 256,
    maxProcesses: 10,
  });
  assert.deepEqual(capped.env, CLIENT_ENV, "systemd-run gets only PATH and the user bus");
  assert.ok(plain.args.includes("--clearenv"), "the payload still starts from a cleared environment");

  // A degraded report never gets a scope, even if a scope host is passed.
  const degraded = probeLinuxSandbox(linuxDeps(fakeScopeDeps(NO_BUS))).report;
  assert.equal(buildLinuxSpawn(spawnOpts(degraded, HOST)).command, "/opt/tools/bin/bwrap");
});

test("the Linux probe checks the first bwrap on PATH by its full path and hands that path to the run", () => {
  const probe = (PATH: string | undefined, files: string[], status = 0) => {
    const checked: string[] = [];
    const deps = linuxDeps(fakeScopeDeps({ env: { ...CLIENT_ENV, PATH } }), status);
    deps.isExecutable = f => files.includes(f);
    const check = deps.check;
    deps.check = (command, args) => (checked.push(command), check(command, args));
    const { bwrap } = probeLinuxSandbox(deps);
    assert.deepEqual(checked, [bwrap], "the run starts the bwrap that was checked");
    return bwrap;
  };
  const both = ["/usr/local/bin/bwrap", "/usr/bin/bwrap"];
  assert.equal(probe("/usr/local/bin:/usr/bin", both), "/usr/local/bin/bwrap");
  assert.equal(probe("/usr/bin:/usr/local/bin", both), "/usr/bin/bwrap");
  assert.equal(probe("/opt/none:/usr/local/bin", both), "/usr/local/bin/bwrap");
  // Relative entries depend on the working directory; "=" would be a variable for `env` in the scope gate.
  assert.equal(probe(".::bin:/opt/a=b:/usr/bin", ["bwrap", "bin/bwrap", "/opt/a=b/bwrap", ...both]), "/usr/bin/bwrap");
  // Not found: the bare name, so that the check fails with the usual reason.
  assert.equal(probe("/opt/none", both, 1), "bwrap");
  assert.equal(probe(undefined, both), "bwrap");
});

class FakeWatcher extends EventEmitter {
  closed = false;
  close() {
    this.closed = true;
  }
}

function fakeFs(files: Record<string, string>) {
  const watchers: FakeWatcher[] = [];
  const impl = {
    readFileSync: ((p: string) => {
      const key = String(p);
      if (!(key in files)) throw Object.assign(new Error("ENOENT " + key), { code: "ENOENT" });
      return files[key];
    }) as never,
    existsSync: ((p: string) => String(p) in files) as never,
    watch: ((_p: string, listener: () => void) => {
      const w = new FakeWatcher();
      w.on("change", listener);
      watchers.push(w);
      return w;
    }) as never,
  };
  return { impl, watchers, files };
}

const SCOPE: ResourceScopeSpec = {
  unit: "adept-a-00000000.scope",
  cgroupDir: "/sys/fs/cgroup" + SLICE + "/app-adept-00000000.slice/adept-a-00000000.scope",
  sliceDir: "/sys/fs/cgroup" + SLICE + "/app-adept-00000000.slice",
  expect: { memoryMax: 67108864, swapMax: 0, pidsMax: 10 },
  maxMemoryMiB: 64,
  maxProcesses: 8,
};

const CAPS = { maxMemoryMiB: 64, maxProcesses: 8 };

function cgroupFiles(over: Record<string, string> = {}) {
  const d = SCOPE.cgroupDir + "/";
  return {
    [d + "memory.max"]: "67108864\n",
    [d + "memory.swap.max"]: "0\n",
    [d + "pids.max"]: "10\n",
    [d + "pids.events"]: "max 0\n",
    [SCOPE.sliceDir + "/memory.events"]: "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n",
    ...over,
  };
}

/** A monitor with recorded hooks; `alive` stands for the spawned process. */
function monitor(impl: ReturnType<typeof fakeFs>["impl"], alive = true) {
  const calls = { violations: [] as string[], confirmed: 0 };
  const mon = new ResourceScopeMonitor(
    SCOPE,
    {
      onViolation: r => calls.violations.push(r),
      onConfirmed: () => calls.confirmed++,
      isChildAlive: () => alive,
    },
    impl,
  );
  return { mon, calls };
}

test("monitor strips the scope marker split across chunks and tracks the cgroup counters", () => {
  const { impl, watchers, files } = fakeFs(cgroupFiles());
  const { mon, calls } = monitor(impl);
  const marker = Buffer.from(started(SCOPE.unit));
  assert.equal(mon.filterStderr(marker.subarray(0, 5)).length, 0);
  assert.equal(mon.filterStderr(marker.subarray(5, 20)).length, 0);
  const rest = mon.filterStderr(Buffer.concat([marker.subarray(20), Buffer.from("Traceback ...\n")]));
  assert.equal(rest.toString(), "Traceback ...\n");
  assert.equal(mon.filterStderr(Buffer.from("more\n")).toString(), "more\n");
  assert.deepEqual(calls, { violations: [], confirmed: 1 });
  assert.equal(watchers.length, 1);

  // Before the hierarchical pids.events, a refused fork is counted in the scope only: what was seen there is kept.
  files[SCOPE.cgroupDir + "/pids.events"] = "max 3\n";
  watchers[0].emit("change");
  // The scope is removed before the host looks; the run's slice still has the memory counters.
  for (const k of Object.keys(files)) if (k.startsWith(SCOPE.cgroupDir)) delete files[k];
  files[SCOPE.sliceDir + "/memory.events"] = "oom 1\noom_kill 1\noom_group_kill 1\n";
  const { observation, leftover } = mon.finish();
  assert.deepEqual(observation, {
    started: true,
    limitsConfirmed: true,
    oomKills: 1,
    oomAtCap: 1,
    pidsMaxHits: 3,
  });
  assert.equal(leftover.length, 0);
  assert.ok(watchers.every(w => w.closed));
});

test("a process cap hit is read from the run's slice when the scope is gone (hierarchical pids.events)", () => {
  const { impl, files } = fakeFs(cgroupFiles());
  const { mon } = monitor(impl);
  mon.filterStderr(Buffer.from(started(SCOPE.unit)));
  for (const k of Object.keys(files)) if (k.startsWith(SCOPE.cgroupDir)) delete files[k];
  files[SCOPE.sliceDir + "/pids.events"] = "max 2\n";
  assert.equal(mon.finish().observation.pidsMaxHits, 2);
});

test("monitor kills the run when the scope is not confirmed or its limits differ", () => {
  {
    const { impl } = fakeFs(cgroupFiles({ [SCOPE.cgroupDir + "/pids.max"]: "max\n" }));
    const { mon, calls } = monitor(impl);
    mon.filterStderr(Buffer.from(`Running scope as unit: ${SCOPE.unit}\n`));
    assert.equal(calls.violations.length, 1);
    assert.match(
      calls.violations[0],
      /resource limits not applied: memory.max=67108864 memory.swap.max=0 pids.max=max/,
    );
    assert.equal(calls.confirmed, 0, "the gate stays closed");
    const { observation } = mon.finish();
    assert.ok(observation.violation);
    assert.equal(observation.limitsConfirmed, false);
  }
  {
    // systemd-run fails: nothing is announced, its message is kept, and the gate stays closed.
    const { impl } = fakeFs(cgroupFiles());
    const { mon, calls } = monitor(impl);
    const message = "Failed to start transient scope unit: Unit already exists.\n";
    assert.equal(mon.filterStderr(Buffer.from(message)).length, 0);
    const { observation, leftover } = mon.finish();
    assert.equal(observation.started, false);
    assert.equal(leftover.toString(), message);
    assert.equal(calls.confirmed, 0);
  }
  {
    // systemd-run's own warning before the line is passed on and does not reject the run.
    const { impl } = fakeFs(cgroupFiles());
    const { mon, calls } = monitor(impl);
    assert.equal(mon.filterStderr(Buffer.from("some systemd-run warning\nRunning as")).length, 0);
    const out = mon.filterStderr(Buffer.from(started(SCOPE.unit).slice("Running as".length) + "payload\n"));
    assert.equal(out.toString(), "some systemd-run warning\npayload\n");
    assert.deepEqual(calls, { violations: [], confirmed: 1 });
    mon.finish();
  }
  {
    // Another unit's line is not accepted, and endless output without the line is a violation.
    const { impl } = fakeFs(cgroupFiles());
    const { mon, calls } = monitor(impl);
    mon.filterStderr(Buffer.from("Running as unit: adept-b-00000000.scope; invocation ID: 1\n"));
    assert.equal(calls.confirmed, 0);
    mon.filterStderr(Buffer.from("x".repeat(5000)));
    assert.match(calls.violations[0], /did not confirm the resource scope: Running as unit: adept-b/);
    mon.finish();
  }
});

test("a cgroup that is already gone is not a violation; one that is unreadable while the child lives is", async () => {
  {
    const { impl } = fakeFs({});
    const { mon, calls } = monitor(impl, false);
    mon.filterStderr(Buffer.from(started(SCOPE.unit)));
    await new Promise(r => setTimeout(r, 200));
    const { observation } = mon.finish();
    assert.deepEqual(calls, { violations: [], confirmed: 0 });
    assert.equal(observation.started, true);
    assert.equal(observation.limitsConfirmed, false);
    // The exit status decides the outcome.
    assert.equal(
      classifyScopedExit({ ...{ exitCode: 0, signal: null, hostKilled: false }, observation, ...CAPS }),
      null,
    );
  }
  {
    const { impl } = fakeFs({});
    const { mon, calls } = monitor(impl, true);
    mon.filterStderr(Buffer.from(started(SCOPE.unit)));
    assert.deepEqual(calls.violations, [], "looked at again before it counts");
    await new Promise(r => setTimeout(r, 200));
    assert.equal(calls.violations.length, 1);
    assert.match(calls.violations[0], /could not be read: memory.max=unreadable/);
    assert.equal(calls.confirmed, 0);
    mon.finish();
  }
  {
    // Readable on the second look: the run goes on.
    const { impl, files } = fakeFs({});
    const { mon, calls } = monitor(impl, true);
    mon.filterStderr(Buffer.from(started(SCOPE.unit)));
    Object.assign(files, cgroupFiles());
    await new Promise(r => setTimeout(r, 200));
    assert.deepEqual(calls, { violations: [], confirmed: 1 });
    mon.finish();
  }
});

test("a run whose caps were not confirmed never reports them as enforced", () => {
  const report = probeLinuxSandbox(linuxDeps(fakeScopeDeps())).report;
  const ok: ScopeObservation = { started: true, limitsConfirmed: true, oomKills: 0, oomAtCap: 0, pidsMaxHits: 0 };
  assert.equal(reportForObservation(report, undefined), report);
  assert.equal(reportForObservation(report, ok), report);
  const cases: [Partial<ScopeObservation>, RegExp][] = [
    [{ limitsConfirmed: false, violation: "resource limits not applied: pids.max=max" }, /pids\.max=max/],
    [{ limitsConfirmed: false }, /ended before its resource limits could be read back/],
    [{ started: false, limitsConfirmed: false }, /not created or not announced/],
  ];
  for (const [over, reason] of cases) {
    const r = reportForObservation(report, { ...ok, ...over });
    assert.ok(!r.enforcedControls.includes("mem-limit") && !r.enforcedControls.includes("proc-limit"));
    assert.ok(r.enforcedControls.includes("net-deny"), "other controls are untouched");
    assert.deepEqual(
      r.degradedControls.map(d => d.control),
      ["mem-limit", "proc-limit"],
    );
    for (const d of r.degradedControls) assert.match(d.reason, reason);
  }
});

test("a one-shot run with a failed scope check is invalid even if it exited 0; a cap warning is not an error", () => {
  const base = { exitCode: 0, timedOut: false, outputLimitExceeded: false };
  assert.equal(sandboxedRunError(base), null);
  assert.equal(sandboxedRunError({ ...base, resourceNote: "process/thread cap was reached 2 times" }), null);
  assert.equal(
    sandboxedRunError({ ...base, resourceFailed: true, resourceNote: "scope failed: x" }),
    "scope failed: x",
  );
  assert.match(sandboxedRunError({ ...base, resourceFailed: true })!, /resource limits failed/);
  assert.equal(sandboxedRunError({ ...base, exitCode: 3 }), "Exited with code 3");
  assert.equal(sandboxedRunError({ ...base, exitCode: null, limitExceeded: "mem-limit", resourceNote: "oom" }), "oom");
  assert.match(sandboxedRunError({ ...base, timedOut: true })!, /Timed out/);
  assert.match(sandboxedRunError({ ...base, outputLimitExceeded: true })!, /output limit/);
});

test("scoped exits are classified conservatively", () => {
  const obs = (o: Partial<ScopeObservation> = {}): ScopeObservation => ({
    started: true,
    limitsConfirmed: true,
    oomKills: 0,
    oomAtCap: 0,
    pidsMaxHits: 0,
    ...o,
  });
  const base = { exitCode: null, signal: null, hostKilled: false, ...CAPS };
  const kind = (input: Partial<Parameters<typeof classifyScopedExit>[0]>) =>
    classifyScopedExit({ ...base, observation: obs(), ...input });

  assert.equal(kind({ exitCode: 0 }), null);
  assert.equal(kind({ exitCode: 1 }), null);
  const oom = kind({ signal: "SIGKILL", observation: obs({ oomKills: 2, oomAtCap: 1 }) });
  assert.equal(oom?.kind, "mem-limit");
  assert.match((oom as { reason: string }).reason, /maxMemoryMiB=64, cgroup oom=1, oom_kill=2\)$/);
  assert.equal(kind({ signal: "SIGKILL" })?.kind, "unexplained-sigkill");
  // A kill the host sent itself is never blamed on the payload.
  assert.equal(kind({ signal: "SIGKILL", hostKilled: true, observation: obs({ oomKills: 1, oomAtCap: 1 }) }), null);
  const proc = kind({ exitCode: 3, observation: obs({ pidsMaxHits: 1 }) });
  assert.equal(proc?.kind, "proc-limit");
  assert.match((proc as { reason: string }).reason, /maxProcesses=8\) was reached 1 time; exited with status 3/);
  assert.equal(kind({ signal: "SIGABRT", observation: obs({ pidsMaxHits: 4 }) })?.kind, "proc-limit");
  const warn = kind({ exitCode: 0, observation: obs({ pidsMaxHits: 5 }) });
  assert.equal(warn?.kind, "proc-cap-warning");
  assert.match((warn as { note: string }).note, /reached 5 times, results may be degraded/);
  assert.equal(kind({ exitCode: 1, observation: obs({ started: false }) })?.kind, "scope-failed");
  assert.equal(
    kind({ signal: "SIGKILL", hostKilled: true, observation: obs({ violation: "resource limits not applied" }) })?.kind,
    "scope-failed",
  );
});

test("an OOM is classified by the cgroup counters, however the child ended", () => {
  type End = [exitCode: number | null, signal: string | null];
  const killed: End[] = [
    [null, "SIGKILL"], // the kernel's group kill reached bwrap
    [null, "SIGTERM"], // systemd's reaction to the OOM reached bwrap first
    [137, null], // bwrap reports a payload that was SIGKILLed
    [143, null], // bwrap reports a payload that got systemd's SIGTERM
    [1, null], // the payload noticed that a child had been killed
    [0, null], // the main process had finished just before the rest was killed
  ];
  const classify = ([exitCode, signal]: End, oomAtCap: number, oomKills: number, hostKilled = false) =>
    classifyScopedExit({
      exitCode,
      signal,
      hostKilled,
      observation: { started: true, limitsConfirmed: true, oomAtCap, oomKills, pidsMaxHits: 0 },
      ...CAPS,
    });
  for (const end of killed) {
    const own = classify(end, 1, 2);
    assert.equal(own?.kind, "mem-limit", `own ${end}`);
    assert.match((own as { reason: string }).reason, /mem-limit \(maxMemoryMiB=64, cgroup oom=1, oom_kill=2\)$/);
    const outside = classify(end, 0, 1);
    assert.equal(outside?.kind, "external-oom", `external ${end}`);
    assert.match((outside as { reason: string }).reason, /did not reach its own memory cap .*oom=0, oom_kill=1/);
    // Cancel, timeout and output limit are recorded as such, even if the OOM killer struck as well.
    assert.equal(classify(end, 1, 2, true), null, `host ${end}`);
  }
  // `oom` that killed nothing: the run goes on, and its own ending counts.
  for (const end of [
    [0, null],
    [1, null],
    [137, null],
    [143, null],
    [null, "SIGTERM"],
    [null, "SIGSEGV"],
  ] as End[]) {
    assert.equal(classify(end, 3, 0), null, `survived ${end}`);
    assert.equal(classify(end, 0, 0), null, `no OOM ${end}`);
  }
  assert.equal(classify([null, "SIGKILL"], 3, 0)?.kind, "unexplained-sigkill");
  assert.equal(classify([null, "SIGKILL"], 0, 0)?.kind, "unexplained-sigkill");
});

test("requiredControls is validated, normalised and omitted when empty", () => {
  assert.equal("requiredControls" in normalizeSandboxGrant({}), false);
  assert.equal("requiredControls" in normalizeSandboxGrant({ requiredControls: [] }), false);
  assert.deepEqual(
    normalizeSandboxGrant({ requiredControls: ["proc-limit", "mem-limit", "proc-limit"] }).requiredControls,
    ["mem-limit", "proc-limit"],
  );
  for (const bad of [["mem-cap"], "mem-limit", [1]]) {
    assert.throws(
      () => normalizeSandboxGrant({ requiredControls: bad as never }),
      (e: unknown) => e instanceof ServiceError && e.failure.code === "INVALID_REQUEST",
    );
  }
});

test("a required control that is not enforced fails closed with SANDBOX_DENIED", () => {
  const report: SandboxReport = {
    platform: "linux",
    driver: "bwrap",
    enforcedControls: ["net-deny", "timeout"],
    degradedControls: [{ control: "mem-limit", reason: "cgroup v2 memory cap unavailable: no user bus" }],
  };
  assertRequiredControls(normalizeSandboxGrant({}), report);
  assertRequiredControls(normalizeSandboxGrant({ requiredControls: ["net-deny"] }), report);
  assert.throws(
    () => assertRequiredControls(normalizeSandboxGrant({ requiredControls: ["net-deny", "mem-limit"] }), report),
    (e: unknown) =>
      e instanceof ServiceError && e.failure.code === "SANDBOX_DENIED" && /not enforced: mem-limit$/.test(e.message),
  );
});

test("a run start is refused on every OS when a required control is off for that run", t => {
  if (probeSandbox().driver === "none") return t.skip("no OS sandbox on this host");
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec06-required-"));
  const project = new Project(ws);
  t.after(() => {
    project.close();
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  fs.writeFileSync(path.join(ws, "a.mjs"), "console.log('ran')\n");
  const sup = new ScriptSupervisor(project, ws);
  // Loopback turns net-deny off on all three platforms.
  assert.throws(
    () =>
      sup.start({
        attemptId: "denied",
        requestId: "r",
        entrypointPath: "a.mjs",
        runtime: "node",
        grant: { network: "loopback", requiredControls: ["net-deny"] },
      }),
    (e: unknown) =>
      e instanceof ServiceError && e.failure.code === "SANDBOX_DENIED" && /not enforced: net-deny$/.test(e.message),
  );
  assert.equal(project.jobs.has("denied"), false, "nothing is journaled");
  assert.equal(sup.hasActive(), false);
});

test("thread-pool variables follow maxProcesses unless the grant passes the host value through", () => {
  assert.deepEqual(THREAD_POOL_ENV, [
    "OPENBLAS_NUM_THREADS",
    "OMP_NUM_THREADS",
    "MKL_NUM_THREADS",
    "NUMEXPR_MAX_THREADS",
  ]);
  assert.equal(threadPoolSize(64, 24), 24);
  assert.equal(threadPoolSize(64, 128), 32);
  assert.equal(threadPoolSize(1, 24), 1);
  assert.equal(threadPoolSize(3, 24), 1);
  assert.equal(threadPoolSize(10, 4), 4);

  const env = buildScrubbedEnv(normalizeSandboxGrant({ maxProcesses: 2 }));
  for (const key of THREAD_POOL_ENV) assert.equal(env[key], "1", key);

  const prev = process.env.OMP_NUM_THREADS;
  process.env.OMP_NUM_THREADS = "7";
  try {
    const passed = buildScrubbedEnv(normalizeSandboxGrant({ maxProcesses: 2, allowEnv: ["OMP_NUM_THREADS"] }));
    assert.equal(passed.OMP_NUM_THREADS, "7");
    assert.equal(passed.OPENBLAS_NUM_THREADS, "1");
    // Not in allowEnv: the host value never leaks in.
    assert.equal(buildScrubbedEnv(normalizeSandboxGrant({ maxProcesses: 2 })).OMP_NUM_THREADS, "1");
  } finally {
    if (prev === undefined) delete process.env.OMP_NUM_THREADS;
    else process.env.OMP_NUM_THREADS = prev;
  }
});
