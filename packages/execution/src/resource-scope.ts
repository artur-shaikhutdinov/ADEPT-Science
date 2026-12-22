// SEC-06: memory and process caps for the Linux sandbox through a transient systemd user scope (cgroup v2).
//
// The bwrap command runs as `systemd-run --user --scope … -- bwrap …`. systemd creates the scope (with its
// MemoryMax/TasksMax) before it execs bwrap in place, so the payload never runs outside the caps, and the child
// PID and process group the host sees are bwrap's, as before. Everything here is probed at runtime: without a
// reachable user manager with delegated `memory` and `pids` controllers the caps stay in `degradedControls`.
import * as fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";

/** Slice that holds every ADEPT scope (a child of the user manager's app.slice). */
export const ADEPT_SCOPE_SLICE = "app-adept.slice";

/**
 * Tasks that the wrapper itself keeps inside the scope: the outer bwrap and bwrap's init in the new PID namespace.
 * `systemd-run --scope` and `prlimit` exec in place and use none (measured on systemd 259 / bubblewrap 0.11).
 */
export const LINUX_WRAPPER_TASKS = 2;

const PROBE_MEMORY_MIB = 64;
const PROBE_TASKS = 8;
const REASON_MAX = 300;

export type ScopeLimits = {
  /** `memory.max` in bytes. */
  memoryMax: number;
  /** `memory.swap.max` in bytes. */
  swapMax: number;
  /** `pids.max`. */
  pidsMax: number;
};

/** What the probe learned about this host's user manager. */
export type LinuxScopeHost = {
  /** cgroup v2 path of `app-adept.slice`, relative to /sys/fs/cgroup (e.g. `/user.slice/…/app.slice/app-adept.slice`). */
  sliceCgroup: string;
  /** How systemd-run reaches the user manager: PATH plus XDG_RUNTIME_DIR and/or DBUS_SESSION_BUS_ADDRESS. */
  clientEnv: Record<string, string>;
};

/** Per-attempt scope, carried on the spawn spec. */
export type ResourceScopeSpec = {
  /** Unit name, with the `.scope` suffix. */
  unit: string;
  /** Absolute path of the scope's cgroup directory. */
  cgroupDir: string;
  expect: ScopeLimits;
  maxMemoryMiB: number;
  maxProcesses: number;
};

/** `host` is set exactly when the caps can be enforced; otherwise `reason` says why not. */
export type ScopeProbeResult = { ok: boolean; host: LinuxScopeHost | null; reason: string };

export type ScopeProbeDeps = {
  env: Record<string, string | undefined>;
  /** Current uid, or null where there is none (Windows). */
  uid: number | null;
  existsSync: (p: string) => boolean;
  run: (
    command: string,
    args: string[],
    env: Record<string, string>,
  ) => { status: number | null; stdout: string; stderr: string; error?: Error | undefined };
};

export const defaultScopeProbeDeps: ScopeProbeDeps = {
  env: process.env,
  uid: typeof process.getuid === "function" ? process.getuid() : null,
  existsSync: p => fs.existsSync(p),
  run: (command, args, env) => {
    const res = spawnSync(command, args, { encoding: "utf8", timeout: 5000, env });
    return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", error: res.error };
  },
};

/**
 * Environment for systemd-run to reach this user's manager. A host started outside a login session (a CI runner,
 * a service of a lingering user) has no XDG_RUNTIME_DIR; logind's `/run/user/<uid>` (mode 0700, owned by the
 * user) is used then, and only for systemd-run, so nothing else in the host changes which bus it talks to.
 */
export function scopeClientEnv(
  deps: Pick<ScopeProbeDeps, "env" | "uid" | "existsSync">,
): Record<string, string> | null {
  const env: Record<string, string> = {};
  if (deps.env.PATH) env.PATH = deps.env.PATH;
  if (deps.env.XDG_RUNTIME_DIR) env.XDG_RUNTIME_DIR = deps.env.XDG_RUNTIME_DIR;
  if (deps.env.DBUS_SESSION_BUS_ADDRESS) env.DBUS_SESSION_BUS_ADDRESS = deps.env.DBUS_SESSION_BUS_ADDRESS;
  if (!env.XDG_RUNTIME_DIR && !env.DBUS_SESSION_BUS_ADDRESS && deps.uid !== null) {
    const dir = `/run/user/${deps.uid}`;
    if (deps.existsSync(dir + "/systemd/private") || deps.existsSync(dir + "/bus")) env.XDG_RUNTIME_DIR = dir;
  }
  return env.XDG_RUNTIME_DIR || env.DBUS_SESSION_BUS_ADDRESS ? env : null;
}

/** Characters outside `[A-Za-z0-9._-]` become `-`, so systemd-run never rejects the unit name. */
export function scopeUnitName(attemptTag: string, suffix = randomBytes(4).toString("hex")): string {
  const tag = attemptTag.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64) || "attempt";
  return `adept-${tag}-${suffix}.scope`;
}

const SCOPE_LINE_PREFIXES = ["Running as unit: ", "Running scope as unit: "];
const SCOPE_LINE_MAX = 512;

/**
 * The line `systemd-run --scope` prints on stderr once the scope exists, right before it execs the command:
 * `Running as unit: <unit>; invocation ID: <id>` (systemd 259, measured) or `Running scope as unit: <unit>` (older).
 */
export function isScopeStartedLine(line: string, unit: string): boolean {
  return SCOPE_LINE_PREFIXES.some(p => line === p + unit || line.startsWith(p + unit + ";"));
}

function couldBeScopeLine(text: string): boolean {
  return text.length <= SCOPE_LINE_MAX && SCOPE_LINE_PREFIXES.some(p => p.startsWith(text) || text.startsWith(p));
}

export function scopeLimits(maxMemoryMiB: number, maxProcesses: number): ScopeLimits {
  return { memoryMax: maxMemoryMiB * 1024 * 1024, swapMax: 0, pidsMax: maxProcesses + LINUX_WRAPPER_TASKS };
}

/**
 * `systemd-run` arguments up to and including `--`. Not `--quiet`: the "Running as unit" line is how the host
 * learns that the scope (and so the caps) exist before the payload starts.
 */
export function systemdRunScopeArgs(unit: string, maxMemoryMiB: number, tasksMax: number): string[] {
  return [
    // No --collect: it unloads an OOM-killed unit at once, and systemd's Result=oom-kill is the one reliable OOM
    // record (the scope's own memory.events often disappears with the cgroup before the host can read it).
    // Scopes that end normally are unloaded anyway; an OOM-killed one is reset by confirmOomKill().
    "--user",
    "--scope",
    `--slice=${ADEPT_SCOPE_SLICE}`,
    `--unit=${unit}`,
    "-p",
    `MemoryMax=${maxMemoryMiB}M`,
    // Without it a run over MemoryMax swaps instead of being stopped (1 GiB passed under 128M with 4 GiB of swap).
    "-p",
    "MemorySwapMax=0",
    "-p",
    `TasksMax=${tasksMax}`,
    // memory.oom.group=1: an OOM kills the whole run at once with SIGKILL instead of leaving a partial tree.
    "-p",
    "OOMPolicy=kill",
    "--",
  ];
}

const READBACK_SCRIPT =
  'c=$(sed -n "s/^0:://p" /proc/self/cgroup); P="/sys/fs/cgroup$c"; echo "$c"; ' +
  'cat "$P/memory.max" "$P/memory.swap.max" "$P/pids.max" "$P/memory.oom.group"';

function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map(s => s.trim())
      .find(Boolean) ?? ""
  );
}

/**
 * Creates one throwaway scope with the same flags as a run and reads its limits back from inside it. A missing
 * controller, an old systemd that rejects a property, or no user bus all end here with a precise reason.
 */
export function probeResourceScope(deps: ScopeProbeDeps = defaultScopeProbeDeps): ScopeProbeResult {
  const fail = (reason: string): ScopeProbeResult => ({ ok: false, host: null, reason: reason.slice(0, REASON_MAX) });
  if (!deps.existsSync("/sys/fs/cgroup/cgroup.controllers")) {
    return fail("cgroup v2 unified hierarchy is not mounted at /sys/fs/cgroup");
  }
  const clientEnv = scopeClientEnv(deps);
  if (!clientEnv) {
    return fail(
      "no systemd user manager reachable (XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS are unset and " +
        (deps.uid === null ? "the uid is unknown)" : `/run/user/${deps.uid} has no user bus)`),
    );
  }
  const unit = scopeUnitName("probe");
  const res = deps.run(
    "systemd-run",
    [...systemdRunScopeArgs(unit, PROBE_MEMORY_MIB, PROBE_TASKS), "/bin/sh", "-c", READBACK_SCRIPT],
    clientEnv,
  );
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    return fail(code === "ENOENT" ? "systemd-run not found" : "systemd-run failed: " + res.error.message);
  }
  const [startLine = "", ...afterStart] = res.stderr.split("\n");
  const announced = isScopeStartedLine(startLine, unit);
  if (res.status !== 0 || !announced) {
    const detail = firstLine(announced ? afterStart.join("\n") : res.stderr);
    return fail(
      res.status === 0
        ? "systemd-run did not announce the scope: " + (detail || "no output on stderr")
        : "systemd user scope unavailable: " + (detail || "systemd-run exited " + res.status),
    );
  }
  const lines = res.stdout.split(/\r?\n/).map(s => s.trim());
  const cgroup = lines[0] ?? "";
  const expected = [String(PROBE_MEMORY_MIB * 1024 * 1024), "0", String(PROBE_TASKS), "1"];
  const got = lines.slice(1, 5);
  if (!cgroup.startsWith("/") || path.posix.basename(path.posix.dirname(cgroup)) !== ADEPT_SCOPE_SLICE) {
    return fail("systemd user scope landed outside " + ADEPT_SCOPE_SLICE + ": " + (cgroup || "no cgroup path"));
  }
  if (got.join(",") !== expected.join(",")) {
    return fail(
      "cgroup limits not applied in the user scope (memory/pids controllers not delegated?): " +
        "memory.max, memory.swap.max, pids.max, memory.oom.group = " +
        (got.join(", ") || "unreadable"),
    );
  }
  return { ok: true, host: { sliceCgroup: path.posix.dirname(cgroup), clientEnv }, reason: "" };
}

export type ScopeObservation = {
  /** systemd-run announced the scope, so the payload ran inside it. */
  started: boolean;
  /** Set when the scope could not be confirmed or its limits did not match; the run was killed. */
  violation?: string;
  /** Highest `memory.events` `oom_kill` seen. */
  oomKills: number;
  /** Highest `pids.events` `max` seen (fork or thread creation refused at TasksMax). */
  pidsMaxHits: number;
  /** systemd recorded `Result=oom-kill` for the unit (see confirmOomKill). */
  systemdOomKill?: boolean;
};

type FsLike = Pick<typeof fs, "readFileSync" | "existsSync" | "watch">;

function readCounter(fsImpl: FsLike, file: string, key: string): number | null {
  try {
    for (const line of String(fsImpl.readFileSync(file, "utf8")).split("\n")) {
      const [k, v] = line.trim().split(/\s+/);
      if (k === key) return Number(v);
    }
  } catch {
    // The cgroup is removed as soon as the run ends; the caller keeps the last value it read.
  }
  return null;
}

/**
 * Follows one attempt's scope: strips the scope-started line from stderr, checks the applied limits, and keeps
 * the highest OOM and pids counters it sees. The scope's cgroup is removed as soon as the run ends, so the
 * counters are read on every change notification and on a short interval while the run is alive.
 */
export class ResourceScopeMonitor {
  private readonly spec: ResourceScopeSpec;
  private readonly onViolation: (reason: string) => void;
  private readonly fsImpl: FsLike;
  private pending: Buffer = Buffer.alloc(0);
  private decided = false;
  private finished = false;
  private watchers: fs.FSWatcher[] = [];
  private timer: NodeJS.Timeout | undefined;
  private readonly obs: ScopeObservation = { started: false, oomKills: 0, pidsMaxHits: 0 };

  constructor(spec: ResourceScopeSpec, onViolation: (reason: string) => void, fsImpl: FsLike = fs) {
    this.spec = spec;
    this.onViolation = onViolation;
    this.fsImpl = fsImpl;
  }

  /** Returns the stderr bytes that belong to the run (the scope-started line removed). */
  filterStderr(chunk: Buffer): Buffer {
    if (this.decided) return chunk;
    this.pending = Buffer.concat([this.pending, chunk]);
    const nl = this.pending.indexOf(10);
    if (nl < 0) {
      if (couldBeScopeLine(this.pending.toString("utf8"))) return Buffer.alloc(0);
      return this.reject();
    }
    if (!isScopeStartedLine(this.pending.subarray(0, nl).toString("utf8"), this.spec.unit)) return this.reject();
    this.decided = true;
    const rest = this.pending.subarray(nl + 1);
    this.pending = Buffer.alloc(0);
    this.onStarted();
    return rest;
  }

  private reject(): Buffer {
    this.decided = true;
    const out = this.pending;
    this.pending = Buffer.alloc(0);
    this.violate("systemd-run did not confirm the resource scope: " + firstLine(out.toString("utf8")));
    return out;
  }

  private violate(reason: string) {
    if (this.obs.violation || this.finished) return;
    this.obs.violation = reason.slice(0, REASON_MAX);
    this.onViolation(this.obs.violation);
  }

  private onStarted() {
    this.obs.started = true;
    const dir = this.spec.cgroupDir;
    const read = (f: string) => {
      try {
        return String(this.fsImpl.readFileSync(path.posix.join(dir, f), "utf8")).trim();
      } catch {
        return "unreadable";
      }
    };
    const got = { memoryMax: read("memory.max"), swapMax: read("memory.swap.max"), pidsMax: read("pids.max") };
    const want = this.spec.expect;
    if (
      got.memoryMax !== String(want.memoryMax) ||
      got.swapMax !== String(want.swapMax) ||
      got.pidsMax !== String(want.pidsMax)
    ) {
      // The cgroup can only be gone this early if the run already ended; the counters then are lost too.
      this.violate(
        `resource limits not applied: memory.max=${got.memoryMax} memory.swap.max=${got.swapMax} pids.max=${got.pidsMax}`,
      );
      return;
    }
    for (const f of ["memory.events", "pids.events"]) {
      try {
        const w = this.fsImpl.watch(path.posix.join(dir, f), () => this.readEvents());
        w.on("error", () => {});
        this.watchers.push(w);
      } catch {
        // No inotify on this file: the 250 ms interval below still reads the counters.
      }
    }
    this.timer = setInterval(() => this.readEvents(), 250);
    this.timer.unref();
    this.readEvents();
  }

  private readEvents() {
    const dir = this.spec.cgroupDir;
    const oom = readCounter(this.fsImpl, path.posix.join(dir, "memory.events"), "oom_kill");
    const pids = readCounter(this.fsImpl, path.posix.join(dir, "pids.events"), "max");
    if (oom !== null && oom > this.obs.oomKills) this.obs.oomKills = oom;
    if (pids !== null && pids > this.obs.pidsMaxHits) this.obs.pidsMaxHits = pids;
  }

  /** Call once when the child has closed: last read, stops watching, kills anything left in the scope. */
  finish(): { observation: ScopeObservation; leftover: Buffer } {
    if (!this.finished) {
      if (this.obs.started) this.readEvents();
      this.finished = true;
      for (const w of this.watchers) w.close();
      this.watchers = [];
      if (this.timer) clearInterval(this.timer);
      if (this.obs.started && this.fsImpl.existsSync(path.posix.join(this.spec.cgroupDir, "cgroup.procs"))) {
        try {
          const procs = String(this.fsImpl.readFileSync(path.posix.join(this.spec.cgroupDir, "cgroup.procs"), "utf8"));
          if (procs.trim()) killScopeUnit(this.spec.unit);
        } catch {
          // The scope emptied in between.
        }
      }
    }
    const leftover = this.pending;
    this.pending = Buffer.alloc(0);
    return { observation: { ...this.obs }, leftover };
  }
}

/**
 * SIGKILL every process of a scope by unit name (safe against PID reuse after a host restart), then clear the
 * unit if it was left failed (an OOM kill).
 */
export function killScopeUnit(unit: string): boolean {
  if (!/^adept-[A-Za-z0-9._-]+\.scope$/.test(unit)) return false;
  const env = scopeClientEnv(defaultScopeProbeDeps) ?? undefined;
  const res = spawnSync("systemctl", ["--user", "kill", "--signal=SIGKILL", unit], {
    stdio: "ignore",
    timeout: 3000,
    env,
  });
  spawnSync("systemctl", ["--user", "reset-failed", unit], { stdio: "ignore", timeout: 3000, env });
  return res.status === 0;
}

/** True when the run's end may have been an OOM kill that has to be confirmed with systemd. */
export function needsOomConfirmation(obs: ScopeObservation, signal: string | null, hostKilled: boolean): boolean {
  return obs.started && !obs.violation && signal === "SIGKILL" && !hostKilled;
}

function systemctlShow(unit: string, env: NodeJS.ProcessEnv | undefined): Promise<Record<string, string>> {
  return new Promise(resolve => {
    execFile(
      "systemctl",
      ["--user", "show", unit, "-p", "LoadState", "-p", "ActiveState", "-p", "Result"],
      { encoding: "utf8", timeout: 2000, env },
      (_err, stdout) => {
        const props: Record<string, string> = {};
        for (const line of String(stdout ?? "").split("\n")) {
          const i = line.indexOf("=");
          if (i > 0) props[line.slice(0, i)] = line.slice(i + 1).trim();
        }
        resolve(props);
      },
    );
  });
}

/**
 * Waits (up to `timeoutMs`) for systemd to finish the unit after an unexplained SIGKILL and reports whether it
 * recorded `Result=oom-kill`; then clears the failed unit. Measured: 60/60 OOM kills were recorded 100 ms after
 * the child closed, only 24/60 at the moment it closed.
 */
export async function confirmOomKill(unit: string, timeoutMs = 1500): Promise<boolean> {
  if (!/^adept-[A-Za-z0-9._-]+\.scope$/.test(unit)) return false;
  const env = scopeClientEnv(defaultScopeProbeDeps) ?? undefined;
  const deadline = Date.now() + timeoutMs;
  let oom = false;
  for (;;) {
    const p = await systemctlShow(unit, env);
    if (p.Result === "oom-kill") {
      oom = true;
      break;
    }
    const settled = p.LoadState === "not-found" || p.ActiveState === "inactive" || p.ActiveState === "failed";
    if (settled || !p.LoadState || Date.now() > deadline) break;
    await new Promise(r => setTimeout(r, 25));
  }
  await new Promise<void>(resolve =>
    execFile("systemctl", ["--user", "reset-failed", unit], { timeout: 2000, env }, () => resolve()),
  );
  return oom;
}

export type ScopedExitVerdict =
  | { kind: "scope-failed"; reason: string }
  | { kind: "mem-limit"; reason: string }
  | { kind: "unexplained-sigkill"; reason: string }
  | { kind: "proc-limit"; reason: string }
  | { kind: "proc-cap-warning"; note: string };

export function procCapNote(obs: ScopeObservation, maxProcesses: number): string {
  return `process/thread cap (maxProcesses=${maxProcesses}) was reached ${obs.pidsMaxHits} time${obs.pidsMaxHits === 1 ? "" : "s"}`;
}

/**
 * Outcome of a run inside a resource scope that the host did not end itself (cancel, timeout and output limit
 * are decided before this). Conservative: a limit is named only when its cgroup counter confirms it.
 */
export function classifyScopedExit(input: {
  exitCode: number | null;
  signal: string | null;
  hostKilled: boolean;
  observation: ScopeObservation;
  maxMemoryMiB: number;
  maxProcesses: number;
}): ScopedExitVerdict | null {
  const { exitCode, signal, hostKilled, observation: obs } = input;
  if (obs.violation) return { kind: "scope-failed", reason: "Sandbox resource scope failed: " + obs.violation };
  if (!obs.started) {
    return {
      kind: "scope-failed",
      reason:
        "Sandbox resource scope could not be created (systemd-run ended before starting the sandbox): " +
        (signal ? `signal ${signal}` : `status ${exitCode}`),
    };
  }
  if (signal === "SIGKILL" && !hostKilled) {
    if (obs.oomKills > 0 || obs.systemdOomKill) {
      const evidence = [
        ...(obs.oomKills > 0 ? [`cgroup oom_kill=${obs.oomKills}`] : []),
        ...(obs.systemdOomKill ? ["systemd Result=oom-kill"] : []),
      ];
      return {
        kind: "mem-limit",
        reason: `Resource limit exceeded: mem-limit (maxMemoryMiB=${input.maxMemoryMiB}, ${evidence.join(", ")})`,
      };
    }
    return {
      kind: "unexplained-sigkill",
      reason: "Terminated by SIGKILL not requested by the host; OOM not confirmed",
    };
  }
  if (obs.pidsMaxHits > 0) {
    if (exitCode === 0 && !signal) {
      return { kind: "proc-cap-warning", note: procCapNote(obs, input.maxProcesses) + ", results may be degraded" };
    }
    return {
      kind: "proc-limit",
      reason: `Resource limit exceeded: proc-limit (${procCapNote(obs, input.maxProcesses)}; ${
        signal ? `terminated by signal ${signal}` : `exited with status ${exitCode}`
      })`,
    };
  }
  return null;
}
