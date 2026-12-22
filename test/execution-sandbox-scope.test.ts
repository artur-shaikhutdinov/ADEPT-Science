// SEC-06 unit tests: Linux resource scope probe, spawn arguments, cgroup monitor, outcome classifier,
// requiredControls and thread-pool variables. Pure logic with injected dependencies, so it runs on every OS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { normalizeSandboxGrant, ServiceError, type SandboxReport } from "../packages/contracts/src/index.ts";
import {
  ADEPT_SCOPE_SLICE,
  classifyScopedExit,
  LINUX_WRAPPER_TASKS,
  needsOomConfirmation,
  isScopeStartedLine,
  probeResourceScope,
  ResourceScopeMonitor,
  scopeLimits,
  scopeUnitName,
  type ResourceScopeSpec,
  type ScopeObservation,
  type ScopeProbeDeps,
} from "../packages/execution/src/resource-scope.ts";
import { buildLinuxSpawn, probeLinuxSandbox, type LinuxProbeDeps } from "../packages/execution/src/sandbox-linux.ts";
import {
  assertRequiredControls,
  buildScrubbedEnv,
  THREAD_POOL_ENV,
  threadPoolSize,
} from "../packages/execution/src/sandbox.ts";

const SLICE = "/user.slice/user-1000.slice/user@1000.service/app.slice/" + ADEPT_SCOPE_SLICE;
const CLIENT_ENV = { PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: "/run/user/1000" };
const HOST = { sliceCgroup: SLICE, clientEnv: CLIENT_ENV };
// No XDG_RUNTIME_DIR / DBUS_SESSION_BUS_ADDRESS and no logind runtime dir either.
const NO_BUS: Partial<ScopeProbeDeps> = { env: {}, existsSync: p => !p.startsWith("/run/user/") };
// What systemd 259 prints on stderr before it execs the command (measured in WSL2 Ubuntu 26.04).
const started = (unit: string) => `Running as unit: ${unit}; invocation ID: 9f2c3e46e01b434eb1db41d9405825c0\n`;

function unitFrom(args: string[]): string {
  const arg = args.find(a => a.startsWith("--unit="));
  assert.ok(arg, "systemd-run gets --unit=");
  return arg.slice("--unit=".length);
}

function fakeScopeDeps(over: Partial<ScopeProbeDeps> & { stdout?: (unit: string) => string } = {}): ScopeProbeDeps {
  const calls: string[][] = [];
  const deps: ScopeProbeDeps & { calls: string[][] } = {
    calls,
    env: { XDG_RUNTIME_DIR: "/run/user/1000", PATH: "/usr/bin:/bin" },
    uid: 1000,
    existsSync: () => true,
    run: (command, args) => {
      calls.push([command, ...args]);
      const unit = unitFrom(args);
      const stdout = over.stdout ? over.stdout(unit) : `${SLICE}/${unit}\n67108864\n0\n8\n1\n`;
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
  const deps = fakeScopeDeps() as ScopeProbeDeps & { calls: string[][] };
  const res = probeResourceScope(deps);
  assert.deepEqual(res, { ok: true, host: HOST, reason: "" });
  const args = deps.calls[0];
  assert.equal(args[0], "systemd-run");
  for (const want of [
    "--user",
    "--scope",
    `--slice=${ADEPT_SCOPE_SLICE}`,
    "MemoryMax=64M",
    "MemorySwapMax=0",
    "TasksMax=8",
    "OOMPolicy=kill",
  ]) {
    assert.ok(args.includes(want), "probe passes " + want);
  }
  assert.ok(!args.includes("--quiet"), "the scope-started line must stay on");
  assert.ok(!args.includes("--collect"), "--collect would drop systemd's Result=oom-kill");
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
        run: (_command, args) => ({ status: 0, stdout: `${SLICE}/${unitFrom(args)}\n67108864\n0\n8\n1\n`, stderr: "" }),
      }),
      /systemd-run did not announce the scope: no output on stderr/,
    ],
    [
      "pids not delegated",
      fakeScopeDeps({ stdout: unit => `${SLICE}/${unit}\n67108864\n0\nmax\n1\n` }),
      /cgroup limits not applied .*67108864, 0, max, 1/,
    ],
    ["memory not delegated", fakeScopeDeps({ stdout: unit => `${SLICE}/${unit}\n8\n` }), /cgroup limits not applied/],
    [
      "wrong slice",
      fakeScopeDeps({ stdout: unit => `/user.slice/other.slice/${unit}\n67108864\n0\n8\n1\n` }),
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
  return { ...scope, check: () => ({ status: bwrapStatus, reason: "bwrap: setting up uid map: Permission denied" }) };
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
  assert.deepEqual(calls, [{ PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1001" }]);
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

function spawnOpts(probe: SandboxReport, scope: typeof HOST | null) {
  return {
    runtimeExe: "/usr/bin/python3",
    runtimeArgs: ["-s"],
    entrypointLogical: "main.py",
    scriptArgs: ["/work/in/input.json"],
    attemptIn: "/tmp/a/in",
    attemptOut: "/tmp/a/out",
    attemptTmp: "/tmp/a/tmp",
    grant: normalizeSandboxGrant({ maxMemoryMiB: 256, maxProcesses: 10 }),
    env: { LANG: "C.UTF-8" },
    probe,
    scope,
    attemptTag: "att/1",
  };
}

test("buildLinuxSpawn wraps the unchanged bwrap command in a capped scope", () => {
  const probe = probeLinuxSandbox(linuxDeps(fakeScopeDeps())).report;
  const plain = buildLinuxSpawn(spawnOpts(probe, null));
  assert.equal(plain.command, "bwrap");
  assert.equal(plain.resourceScope, undefined);

  const capped = buildLinuxSpawn(spawnOpts(probe, HOST));
  assert.equal(capped.command, "systemd-run");
  assert.equal(capped.detached, true);
  const sep = capped.args.indexOf("--");
  const head = capped.args.slice(0, sep);
  for (const want of [
    "--user",
    "--scope",
    `--slice=${ADEPT_SCOPE_SLICE}`,
    "MemoryMax=256M",
    "MemorySwapMax=0",
    "TasksMax=12",
    "OOMPolicy=kill",
  ]) {
    assert.ok(head.includes(want), "scope gets " + want);
  }
  assert.equal(capped.args[sep + 1], "bwrap");
  assert.deepEqual(capped.args.slice(sep + 2), plain.args, "bwrap arguments are unchanged");
  const unit = unitFrom(head);
  assert.match(unit, /^adept-att-1-[0-9a-f]{8}\.scope$/);
  assert.deepEqual(capped.resourceScope, {
    unit,
    cgroupDir: "/sys/fs/cgroup" + SLICE + "/" + unit,
    expect: { memoryMax: 256 * 1024 * 1024, swapMax: 0, pidsMax: 12 },
    maxMemoryMiB: 256,
    maxProcesses: 10,
  });
  assert.deepEqual(capped.env, CLIENT_ENV, "systemd-run gets only PATH and the user bus");
  assert.ok(plain.args.includes("--clearenv"), "the payload still starts from a cleared environment");

  // A degraded report never gets a scope, even if a scope host is passed.
  const degraded = probeLinuxSandbox(linuxDeps(fakeScopeDeps(NO_BUS))).report;
  assert.equal(buildLinuxSpawn(spawnOpts(degraded, HOST)).command, "bwrap");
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
  cgroupDir: "/sys/fs/cgroup" + SLICE + "/adept-a-00000000.scope",
  expect: { memoryMax: 67108864, swapMax: 0, pidsMax: 10 },
  maxMemoryMiB: 64,
  maxProcesses: 8,
};

function cgroupFiles(over: Record<string, string> = {}) {
  const d = SCOPE.cgroupDir + "/";
  return {
    [d + "memory.max"]: "67108864\n",
    [d + "memory.swap.max"]: "0\n",
    [d + "pids.max"]: "10\n",
    [d + "memory.events"]: "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n",
    [d + "pids.events"]: "max 0\n",
    ...over,
  };
}

test("monitor strips the scope marker split across chunks and tracks the cgroup counters", () => {
  const { impl, watchers, files } = fakeFs(cgroupFiles());
  const violations: string[] = [];
  const mon = new ResourceScopeMonitor(SCOPE, r => violations.push(r), impl);
  const marker = Buffer.from(started(SCOPE.unit));
  assert.equal(mon.filterStderr(marker.subarray(0, 5)).length, 0);
  assert.equal(mon.filterStderr(marker.subarray(5, 20)).length, 0);
  const rest = mon.filterStderr(Buffer.concat([marker.subarray(20), Buffer.from("Traceback ...\n")]));
  assert.equal(rest.toString(), "Traceback ...\n");
  assert.equal(mon.filterStderr(Buffer.from("more\n")).toString(), "more\n");
  assert.deepEqual(violations, []);
  assert.equal(watchers.length, 2);

  files[SCOPE.cgroupDir + "/pids.events"] = "max 3\n";
  watchers[1].emit("change");
  files[SCOPE.cgroupDir + "/memory.events"] = "oom 1\noom_kill 1\noom_group_kill 1\n";
  // The cgroup is removed when the run ends; the counters seen before must survive that.
  const { observation, leftover } = (() => {
    watchers[0].emit("change");
    for (const k of Object.keys(files)) delete files[k];
    return mon.finish();
  })();
  assert.deepEqual(observation, { started: true, oomKills: 1, pidsMaxHits: 3 });
  assert.equal(leftover.length, 0);
  assert.ok(watchers.every(w => w.closed));
});

test("monitor kills the run when the scope is not confirmed or its limits differ", () => {
  {
    const { impl } = fakeFs(cgroupFiles());
    const violations: string[] = [];
    const mon = new ResourceScopeMonitor(SCOPE, r => violations.push(r), impl);
    const out = mon.filterStderr(Buffer.from("Failed to start transient scope unit: Unit already exists.\n"));
    assert.equal(out.toString(), "Failed to start transient scope unit: Unit already exists.\n");
    assert.equal(violations.length, 1);
    assert.match(violations[0], /did not confirm the resource scope: Failed to start transient scope unit/);
    assert.equal(mon.finish().observation.started, false);
  }
  {
    const { impl } = fakeFs(cgroupFiles({ [SCOPE.cgroupDir + "/pids.max"]: "max\n" }));
    const violations: string[] = [];
    const mon = new ResourceScopeMonitor(SCOPE, r => violations.push(r), impl);
    mon.filterStderr(Buffer.from(`Running scope as unit: ${SCOPE.unit}\n`));
    assert.equal(violations.length, 1);
    assert.match(violations[0], /resource limits not applied: memory.max=67108864 memory.swap.max=0 pids.max=max/);
    assert.ok(mon.finish().observation.violation);
  }
  {
    // A run that ends before the whole line arrived: the held bytes are given back, the scope never started.
    const { impl } = fakeFs(cgroupFiles());
    const mon = new ResourceScopeMonitor(SCOPE, () => {}, impl);
    mon.filterStderr(Buffer.from("Running as unit: adept-a"));
    const { observation, leftover } = mon.finish();
    assert.equal(observation.started, false);
    assert.equal(leftover.toString(), "Running as unit: adept-a");
  }
  {
    // Another unit's line, or one that never ends, is not accepted.
    const { impl } = fakeFs(cgroupFiles());
    const violations: string[] = [];
    const mon = new ResourceScopeMonitor(SCOPE, r => violations.push(r), impl);
    mon.filterStderr(Buffer.from("Running as unit: adept-b-00000000.scope; invocation ID: 1\n"));
    const long = new ResourceScopeMonitor(SCOPE, r => violations.push(r), impl);
    long.filterStderr(Buffer.from("Running as unit: " + "x".repeat(600)));
    assert.equal(violations.length, 2);
  }
});

test("scoped exits are classified conservatively", () => {
  const obs = (o: Partial<ScopeObservation> = {}): ScopeObservation => ({
    started: true,
    oomKills: 0,
    pidsMaxHits: 0,
    ...o,
  });
  const base = { exitCode: null, signal: null, hostKilled: false, maxMemoryMiB: 64, maxProcesses: 8 };
  const kind = (input: Partial<Parameters<typeof classifyScopedExit>[0]>) =>
    classifyScopedExit({ ...base, observation: obs(), ...input });

  assert.equal(kind({ exitCode: 0 }), null);
  assert.equal(kind({ exitCode: 1 }), null);
  const oom = kind({ signal: "SIGKILL", observation: obs({ oomKills: 2 }) });
  assert.equal(oom?.kind, "mem-limit");
  assert.match((oom as { reason: string }).reason, /maxMemoryMiB=64, cgroup oom_kill=2/);
  assert.equal(kind({ signal: "SIGKILL" })?.kind, "unexplained-sigkill");
  const bySystemd = kind({ signal: "SIGKILL", observation: obs({ systemdOomKill: true }) });
  assert.equal(bySystemd?.kind, "mem-limit");
  assert.match((bySystemd as { reason: string }).reason, /maxMemoryMiB=64, systemd Result=oom-kill\)$/);
  assert.equal(needsOomConfirmation(obs(), "SIGKILL", false), true);
  assert.equal(needsOomConfirmation(obs(), "SIGKILL", true), false);
  assert.equal(needsOomConfirmation(obs(), null, false), false);
  assert.equal(needsOomConfirmation(obs({ started: false }), "SIGKILL", false), false);
  // A kill the host sent itself is never blamed on the payload.
  assert.equal(kind({ signal: "SIGKILL", hostKilled: true, observation: obs({ oomKills: 1 }) }), null);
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
