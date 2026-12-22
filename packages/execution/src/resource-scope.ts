// SEC-06: memory and process caps for the Linux sandbox through a transient systemd user scope (cgroup v2).
//
// The bwrap command runs as `systemd-run --user --scope … -- bwrap …`. systemd creates the scope (with its
// MemoryMax/TasksMax) before it execs the command in place, so the payload never runs outside the caps, and the
// child PID and process group the host sees are bwrap's, as before. bwrap itself starts only after the host has read
// the limits back (see SCOPE_GATE_SCRIPT). Everything here is probed at runtime: without a
// reachable user manager with delegated `memory` and `pids` controllers the caps stay in `degradedControls`.
import * as fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Writable } from "node:stream";
import { execFile, spawnSync, type ChildProcess } from "node:child_process";
import type { SandboxReport } from "../../contracts/src/index.ts";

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
  /** systemd-run knows `--expand-environment` (systemd 254+). Older versions do not expand scope command lines. */
  expandFlag: boolean;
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

/** Fixed, so neither script arguments nor environment values become the unit's description. */
export function scopeDescription(attemptTag: string): string {
  return "ADEPT attempt " + attemptTag.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64);
}

const SCOPE_LINE_PREFIXES = ["Running as unit: ", "Running scope as unit: "];
/** Most stderr that systemd-run may print before it announces the scope. */
const SCOPE_PREAMBLE_MAX = 4096;

/**
 * The line `systemd-run --scope` prints on stderr once the scope exists, right before it execs the command:
 * `Running as unit: <unit>; invocation ID: <id>` (systemd 259, measured) or `Running scope as unit: <unit>` (older).
 */
export function isScopeStartedLine(line: string, unit: string): boolean {
  return SCOPE_LINE_PREFIXES.some(p => line === p + unit || line.startsWith(p + unit + ";"));
}

/** File descriptor on which the host lets bwrap start. */
export const SCOPE_GATE_FD = 3;

/**
 * Runs inside the scope, before bwrap: waits until the host has read the limits back and writes a line to the gate.
 * If the host dies or gives up, `read` sees end-of-file and bwrap never starts. (bwrap's own --block-fd starts the
 * payload on end-of-file, and its inner process outlived a SIGTERM while it was waiting.)
 * `env -i` keeps the host's PATH and bus address out of /proc/1/environ inside the sandbox. Both exec in place.
 */
const SCOPE_GATE_SCRIPT = `IFS= read -r _ <&${SCOPE_GATE_FD} && exec env -i "$@" ${SCOPE_GATE_FD}<&-`;

/** Lets a scoped command start. The host spawned it with a pipe at SCOPE_GATE_FD. */
export function openScopeGate(child: ChildProcess) {
  const gate = child.stdio[SCOPE_GATE_FD] as Writable | null | undefined;
  // The child may have ended in between; its exit status is what counts then.
  gate?.on("error", () => {});
  gate?.end("\n");
}

export function gatedScopeCommand(command: string, args: string[]): string[] {
  return ["/bin/sh", "-c", SCOPE_GATE_SCRIPT, "adept-gate", command, ...args];
}

export function scopeLimits(maxMemoryMiB: number, maxProcesses: number): ScopeLimits {
  return { memoryMax: maxMemoryMiB * 1024 * 1024, swapMax: 0, pidsMax: maxProcesses + LINUX_WRAPPER_TASKS };
}

/**
 * `systemd-run` arguments up to and including `--`. Not `--quiet`: the "Running as unit" line is how the host
 * learns that the scope (and so the caps) exist before the payload starts.
 */
export function systemdRunScopeArgs(opts: {
  unit: string;
  /** From scopeDescription(). systemd-run's default is the whole command line, which systemd logs and saves. */
  description: string;
  maxMemoryMiB: number;
  tasksMax: number;
  expandFlag: boolean;
}): string[] {
  const { unit, description, maxMemoryMiB, tasksMax, expandFlag } = opts;
  return [
    // No --collect: it unloads an OOM-killed unit at once, and systemd's Result=oom-kill is the one reliable OOM
    // record (the scope's own memory.events often disappears with the cgroup before the host can read it).
    // Scopes that end normally are unloaded anyway; an OOM-killed one is reset by confirmOomKill().
    "--user",
    "--scope",
    `--slice=${ADEPT_SCOPE_SLICE}`,
    `--unit=${unit}`,
    `--description=${description}`,
    // systemd 258+ otherwise rewrites `$VAR`, `${VAR}` and `$$` in script arguments and environment values.
    ...(expandFlag ? ["--expand-environment=no"] : []),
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
  'printf "%s\\n" "$*"; c=$(sed -n "s/^0:://p" /proc/self/cgroup); P="/sys/fs/cgroup$c"; echo "$c"; ' +
  'cat "$P/memory.max" "$P/memory.swap.max" "$P/pids.max" "$P/memory.oom.group"';
/** Must come back unchanged: proves that systemd-run passes arguments through verbatim. */
const VERBATIM_ARGS = ["$ADEPT_PROBE", "${ADEPT_PROBE}", "$$"];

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
  const attempt = (expandFlag: boolean) =>
    deps.run(
      "systemd-run",
      [
        ...systemdRunScopeArgs({
          unit,
          description: "ADEPT sandbox probe",
          maxMemoryMiB: PROBE_MEMORY_MIB,
          tasksMax: PROBE_TASKS,
          expandFlag,
        }),
        "/bin/sh",
        "-c",
        READBACK_SCRIPT,
        "adept-probe",
        ...VERBATIM_ARGS,
      ],
      clientEnv,
    );
  let expandFlag = true;
  let res = attempt(expandFlag);
  if (!res.error && res.status !== 0 && /(unrecognized|unknown|invalid) option.*expand-environment/i.test(res.stderr)) {
    // systemd before 254: the option does not exist, and scope command lines are never expanded.
    expandFlag = false;
    res = attempt(expandFlag);
  }
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    return fail(code === "ENOENT" ? "systemd-run not found" : "systemd-run failed: " + res.error.message);
  }
  const stderrLines = res.stderr.split("\n");
  const startIndex = stderrLines.findIndex(l => isScopeStartedLine(l, unit));
  const announced = startIndex >= 0;
  if (res.status !== 0 || !announced) {
    const detail = firstLine(stderrLines.slice(startIndex + 1).join("\n"));
    return fail(
      res.status === 0
        ? "systemd-run did not announce the scope: " + (detail || "no output on stderr")
        : "systemd user scope unavailable: " + (detail || "systemd-run exited " + res.status),
    );
  }
  const lines = res.stdout.split(/\r?\n/).map(s => s.trim());
  if (lines[0] !== VERBATIM_ARGS.join(" ")) {
    return fail("systemd-run changes the command's arguments: got " + JSON.stringify(lines[0] ?? ""));
  }
  const cgroup = lines[1] ?? "";
  const expected = [String(PROBE_MEMORY_MIB * 1024 * 1024), "0", String(PROBE_TASKS), "1"];
  const got = lines.slice(2, 6);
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
  return { ok: true, host: { sliceCgroup: path.posix.dirname(cgroup), clientEnv, expandFlag }, reason: "" };
}

export type ScopeObservation = {
  /** systemd-run announced the scope, so the payload ran inside it. */
  started: boolean;
  /** The host read the scope's limits back and they matched the grant. bwrap starts only after that. */
  limitsConfirmed: boolean;
  /** Set when the scope could not be confirmed or its limits did not match; the run was killed. */
  violation?: string;
  /** Highest `memory.events` `oom_kill` seen: processes killed by any OOM killer, not only by this scope's cap. */
  oomKills: number;
  /** Highest `memory.events` `oom` seen: allocations that failed at this scope's own memory.max. */
  oomAtCap: number;
  /** Highest `pids.events` `max` seen (fork or thread creation refused at TasksMax). */
  pidsMaxHits: number;
  /** What systemd recorded for the unit after an unexplained SIGKILL (see confirmOomKill). */
  systemd?: SystemdOomRecord;
};

export type SystemdOomRecord = {
  /** `Result=oom-kill`. systemd also sets it for a host-wide OOM and for systemd-oomd. */
  oomKill: boolean;
  /** `MemoryPeak` in bytes; null where systemd does not record it. */
  memoryPeak: number | null;
};

type FsLike = Pick<typeof fs, "readFileSync" | "existsSync" | "watch">;

function readCounters(fsImpl: FsLike, file: string): Record<string, number> {
  const out: Record<string, number> = {};
  try {
    for (const line of String(fsImpl.readFileSync(file, "utf8")).split("\n")) {
      const [k, v] = line.trim().split(/\s+/);
      if (k && /^\d+$/.test(v ?? "")) out[k] = Number(v);
    }
  } catch {
    // The cgroup is removed as soon as the run ends; the caller keeps the last values it read.
  }
  return out;
}

export type ScopeMonitorHooks = {
  /** The scope or its limits are wrong: the host must kill the run. */
  onViolation: (reason: string) => void;
  /** The limits were read back and match: the host opens the gate, and bwrap starts. */
  onConfirmed: () => void;
  isChildAlive: () => boolean;
};

/** Second look at limit files that were unreadable while the child was alive (it may have been exiting). */
const LIMITS_RECHECK_MS = 100;

/**
 * Follows one attempt's scope: takes systemd-run's scope-started line out of stderr, checks the applied limits, opens
 * the gate, and keeps the highest OOM and pids counters it sees. The scope's cgroup is removed as soon as the run
 * ends, so the counters are read on every change notification and on a short interval while the run is alive.
 */
export class ResourceScopeMonitor {
  private readonly spec: ResourceScopeSpec;
  private readonly hooks: ScopeMonitorHooks;
  private readonly fsImpl: FsLike;
  private pending: Buffer = Buffer.alloc(0);
  private decided = false;
  private finished = false;
  private watchers: fs.FSWatcher[] = [];
  private timer: NodeJS.Timeout | undefined;
  private recheck: NodeJS.Timeout | undefined;
  private readonly obs: ScopeObservation = {
    started: false,
    limitsConfirmed: false,
    oomKills: 0,
    oomAtCap: 0,
    pidsMaxHits: 0,
  };

  constructor(spec: ResourceScopeSpec, hooks: ScopeMonitorHooks, fsImpl: FsLike = fs) {
    this.spec = spec;
    this.hooks = hooks;
    this.fsImpl = fsImpl;
  }

  /**
   * Returns the stderr bytes to record, without the scope-started line. Until that line arrives only systemd-run can
   * write here (bwrap is behind the gate), so its own warnings before the line are held back and then passed on.
   */
  filterStderr(chunk: Buffer): Buffer {
    if (this.decided) return chunk;
    this.pending = Buffer.concat([this.pending, chunk]);
    let from = 0;
    for (let nl = this.pending.indexOf(10); nl >= 0; from = nl + 1, nl = this.pending.indexOf(10, from)) {
      if (!isScopeStartedLine(this.pending.subarray(from, nl).toString("utf8"), this.spec.unit)) continue;
      const out = Buffer.concat([this.pending.subarray(0, from), this.pending.subarray(nl + 1)]);
      this.decided = true;
      this.pending = Buffer.alloc(0);
      this.onStarted();
      return out;
    }
    if (this.pending.length <= SCOPE_PREAMBLE_MAX) return Buffer.alloc(0);
    const out = this.pending;
    this.decided = true;
    this.pending = Buffer.alloc(0);
    this.violate("systemd-run did not confirm the resource scope: " + firstLine(out.toString("utf8")));
    return out;
  }

  private violate(reason: string) {
    if (this.obs.violation || this.finished) return;
    this.obs.violation = reason.slice(0, REASON_MAX);
    this.hooks.onViolation(this.obs.violation);
  }

  private onStarted() {
    this.obs.started = true;
    this.checkLimits(false);
  }

  /**
   * Only limits that were read and differ, or that stay unreadable while the child is alive, are a violation. If the
   * child is gone, systemd has already removed the cgroup; the gate was never opened, and the exit status decides.
   */
  private checkLimits(isRecheck: boolean) {
    if (this.finished) return;
    const read = (f: string): string | null => {
      try {
        return String(this.fsImpl.readFileSync(path.posix.join(this.spec.cgroupDir, f), "utf8")).trim();
      } catch {
        return null;
      }
    };
    const { memoryMax, swapMax, pidsMax } = this.spec.expect;
    const limits = [
      { file: "memory.max", want: String(memoryMax), got: read("memory.max") },
      { file: "memory.swap.max", want: String(swapMax), got: read("memory.swap.max") },
      { file: "pids.max", want: String(pidsMax), got: read("pids.max") },
    ];
    const describe = () => limits.map(l => `${l.file}=${l.got ?? "unreadable"}`).join(" ");
    if (limits.some(l => l.got !== null && l.got !== l.want)) {
      this.violate("resource limits not applied: " + describe());
      return;
    }
    if (limits.some(l => l.got === null)) {
      if (!this.hooks.isChildAlive()) return;
      if (isRecheck) this.violate("resource limits could not be read: " + describe());
      else this.recheck = setTimeout(() => this.checkLimits(true), LIMITS_RECHECK_MS);
      return;
    }
    this.obs.limitsConfirmed = true;
    this.watchEvents();
    this.hooks.onConfirmed();
  }

  private watchEvents() {
    for (const f of ["memory.events", "pids.events"]) {
      try {
        const w = this.fsImpl.watch(path.posix.join(this.spec.cgroupDir, f), () => this.readEvents());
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
    const mem = readCounters(this.fsImpl, path.posix.join(dir, "memory.events"));
    const pids = readCounters(this.fsImpl, path.posix.join(dir, "pids.events"));
    this.obs.oomKills = Math.max(this.obs.oomKills, mem.oom_kill ?? 0);
    this.obs.oomAtCap = Math.max(this.obs.oomAtCap, mem.oom ?? 0);
    this.obs.pidsMaxHits = Math.max(this.obs.pidsMaxHits, pids.max ?? 0);
  }

  /** Call once when the child has closed: last read, stops watching, kills anything left in the scope. */
  finish(): { observation: ScopeObservation; leftover: Buffer } {
    if (!this.finished) {
      if (this.obs.started) this.readEvents();
      this.finished = true;
      for (const w of this.watchers) w.close();
      this.watchers = [];
      if (this.timer) clearInterval(this.timer);
      if (this.recheck) clearTimeout(this.recheck);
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
      ["--user", "show", unit, "-p", "LoadState", "-p", "ActiveState", "-p", "Result", "-p", "MemoryPeak"],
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
 * recorded `Result=oom-kill`, and the memory peak; then clears the failed unit. Measured: 60/60 OOM kills were
 * recorded 100 ms after the child closed, only 24/60 at the moment it closed.
 */
export async function confirmOomKill(unit: string, timeoutMs = 1500): Promise<SystemdOomRecord> {
  const record: SystemdOomRecord = { oomKill: false, memoryPeak: null };
  if (!/^adept-[A-Za-z0-9._-]+\.scope$/.test(unit)) return record;
  const env = scopeClientEnv(defaultScopeProbeDeps) ?? undefined;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const p = await systemctlShow(unit, env);
    if (p.Result === "oom-kill") {
      record.oomKill = true;
      // "[not set]", or absent before systemd 255.
      const peak = /^\d+$/.test(p.MemoryPeak ?? "") ? Number(p.MemoryPeak) : NaN;
      if (Number.isSafeInteger(peak)) record.memoryPeak = peak;
      break;
    }
    const settled = p.LoadState === "not-found" || p.ActiveState === "inactive" || p.ActiveState === "failed";
    if (settled || !p.LoadState || Date.now() > deadline) break;
    await new Promise(r => setTimeout(r, 25));
  }
  await new Promise<void>(resolve =>
    execFile("systemctl", ["--user", "reset-failed", unit], { timeout: 2000, env }, () => resolve()),
  );
  return record;
}

export type ScopedExitVerdict =
  | { kind: "scope-failed"; reason: string }
  | { kind: "mem-limit"; reason: string }
  | { kind: "external-oom"; reason: string }
  | { kind: "unexplained-sigkill"; reason: string }
  | { kind: "proc-limit"; reason: string }
  | { kind: "proc-cap-warning"; note: string };

export function procCapNote(obs: ScopeObservation, maxProcesses: number): string {
  return `process/thread cap (maxProcesses=${maxProcesses}) was reached ${obs.pidsMaxHits} time${obs.pidsMaxHits === 1 ? "" : "s"}`;
}

/** Largest single allocation for which the kernel invokes the OOM killer (8 pages), so a peak may stop just short. */
const PEAK_SLACK_BYTES = 8 * 4096;

/**
 * Evidence that the scope's own MemoryMax was hit, or null. `oom_kill` and `Result=oom-kill` alone do not show that:
 * a host-wide OOM kill and systemd-oomd set them too.
 */
function ownMemoryCapEvidence(obs: ScopeObservation, maxMemoryMiB: number): string | null {
  if (obs.oomAtCap > 0) return `cgroup oom=${obs.oomAtCap}, oom_kill=${obs.oomKills}`;
  // A kill that memory.events recorded without an `oom` at this cap came from outside.
  if (obs.oomKills > 0) return null;
  const peak = obs.systemd?.memoryPeak ?? null;
  if (obs.systemd?.oomKill && peak !== null && peak >= maxMemoryMiB * 1024 * 1024 - PEAK_SLACK_BYTES) {
    return `systemd Result=oom-kill, MemoryPeak=${peak}`;
  }
  return null;
}

/** The report for a run whose caps could not be confirmed: never claims them as enforced. */
export function reportForObservation(report: SandboxReport, obs: ScopeObservation | undefined): SandboxReport {
  if (!obs || (obs.limitsConfirmed && !obs.violation)) return report;
  const reason =
    obs.violation ??
    (obs.started
      ? "the run ended before its resource limits could be read back"
      : "the resource scope was not created or not announced");
  return {
    ...report,
    enforcedControls: report.enforcedControls.filter(c => c !== "mem-limit" && c !== "proc-limit"),
    degradedControls: [...report.degradedControls, { control: "mem-limit", reason }, { control: "proc-limit", reason }],
  };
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
    const evidence = ownMemoryCapEvidence(obs, input.maxMemoryMiB);
    if (evidence) {
      return {
        kind: "mem-limit",
        reason: `Resource limit exceeded: mem-limit (maxMemoryMiB=${input.maxMemoryMiB}, ${evidence})`,
      };
    }
    if (obs.oomKills > 0 || obs.systemd?.oomKill) {
      return {
        kind: "external-oom",
        reason:
          "Terminated by an OOM kill, but the run's own memory cap was not confirmed as the cause " +
          `(maxMemoryMiB=${input.maxMemoryMiB}, peak ${obs.systemd?.memoryPeak ?? "unknown"} bytes); ` +
          "the host may have been out of memory",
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
