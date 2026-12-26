import * as fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { SandboxControl, SandboxDegradedControl, SandboxGrant, SandboxReport } from "../../contracts/src/index.ts";
import {
  defaultScopeProbeDeps,
  gatedScopeCommand,
  probeResourceScope,
  runSliceName,
  scopeDescription,
  scopeLimits,
  scopeUnitName,
  systemdRunScopeArgs,
  type LinuxScopeHost,
  type ResourceScopeSpec,
  type ScopeProbeDeps,
  type ScopeProbeResult,
} from "./resource-scope.ts";

export type SandboxSpawnSpec = {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  detached: boolean;
  controlViaStdin: boolean;
  report: SandboxReport;
  /**
   * Linux only: the systemd user scope that caps memory and tasks for this attempt (SEC-06). The command then waits
   * on SCOPE_GATE_FD: the host must open that pipe and write a line once ResourceScopeMonitor confirms the limits.
   */
  resourceScope?: ResourceScopeSpec;
};

export type LinuxSandboxProbe = {
  report: SandboxReport;
  scope: LinuxScopeHost | null;
  /** The bwrap that was probed; the run starts this same file. */
  bwrap: string;
};

export type LinuxProbeDeps = ScopeProbeDeps & {
  /** Runs the bwrap and prlimit checks; returns the exit status and, on failure, a reason. */
  check: (command: string, args: string[]) => { status: number | null; reason: string };
  isExecutable: (file: string) => boolean;
};

export function formatLinuxCheckReason(
  command: string,
  res: { status: number | null; error?: Error | undefined; stderr?: string | null | undefined },
): string {
  const err = res.error as NodeJS.ErrnoException | undefined;
  if (err?.code === "ENOENT" && path.posix.basename(command) === "bwrap") {
    return "bubblewrap (bwrap) was not found on PATH; install it (e.g., sudo apt-get install -y bubblewrap) to enable the Linux sandbox".slice(
      0,
      300,
    );
  }
  return (res.error?.message || res.stderr?.trim() || command + " check exited " + res.status).slice(0, 300);
}

const defaultLinuxProbeDeps: LinuxProbeDeps = {
  ...defaultScopeProbeDeps,
  check: (command, args) => {
    const res = spawnSync(command, args, { encoding: "utf8", timeout: 5000 });
    return {
      status: res.status,
      reason: formatLinuxCheckReason(command, res),
    };
  },
  isExecutable: file => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  },
};

/**
 * Full path of bwrap from the host's PATH. The run starts bwrap with an empty environment, where only the system's
 * default directories are searched, so a bwrap elsewhere (/usr/local/bin, Nix, Homebrew) passed the probe and then
 * failed to start. Relative PATH entries are skipped: they would depend on the working directory, which for a run is
 * its output folder. So are entries with "=", which `env` in the scope gate would read as a variable.
 */
function findBwrap(deps: LinuxProbeDeps): string {
  for (const dir of (deps.env.PATH ?? "").split(":")) {
    if (!dir.startsWith("/") || dir.includes("=")) continue;
    const file = path.posix.join(dir, "bwrap");
    if (deps.isExecutable(file)) return file;
  }
  return "bwrap";
}

// The scope probe spawns one transient unit (~5-8 ms). It is cached per process; a host whose user manager goes
// away in between is still caught per run, because the run's scope must announce itself before the payload starts.
const SCOPE_PROBE_TTL_MS = 60_000;
let scopeProbeCache: { at: number; result: ScopeProbeResult } | null = null;

export function resetLinuxProbeCache() {
  scopeProbeCache = null;
}

function cachedScopeProbe(deps: LinuxProbeDeps): ScopeProbeResult {
  if (deps !== defaultLinuxProbeDeps) return probeResourceScope(deps);
  const now = Date.now();
  if (!scopeProbeCache || now - scopeProbeCache.at > SCOPE_PROBE_TTL_MS) {
    scopeProbeCache = { at: now, result: probeResourceScope(deps) };
  }
  return scopeProbeCache.result;
}

function runtimeRoots(runtimeExe: string): string[] {
  const roots = new Set<string>();
  const addAncestors = (exePath: string) => {
    const dir = path.dirname(exePath);
    const parent = path.dirname(dir);
    // Avoid mounting '/' or '/home' broadly; mount the runtime prefix directory (e.g. /opt/hostedtoolcache/Python/3.14/x64 or /usr/local).
    const candidate = path.basename(dir) === "bin" && parent !== "/" ? parent : dir;
    if (candidate !== "/" && candidate !== "/home" && candidate !== "/root" && candidate !== "/tmp") {
      roots.add(candidate);
    }
  };
  addAncestors(path.resolve(runtimeExe));
  try {
    addAncestors(fs.realpathSync(runtimeExe));
  } catch {
    // No real path (broken link, no access): the resolved path added above is enough.
  }
  return [...roots];
}

function systemRoDirs(): string[] {
  const candidates = [
    "/usr",
    "/lib",
    "/lib64",
    "/bin",
    "/sbin",
    "/etc/alternatives",
    "/etc/ld.so.cache",
    "/etc/ssl",
    "/etc/ca-certificates",
  ];
  return candidates.filter(p => fs.existsSync(p));
}

export function probeLinuxSandbox(deps: LinuxProbeDeps = defaultLinuxProbeDeps): LinuxSandboxProbe {
  const sysBinds: string[] = [];
  for (const dir of systemRoDirs()) sysBinds.push("--ro-bind", dir, dir);
  const bwrap = findBwrap(deps);
  const check = deps.check(bwrap, ["--unshare-all", "--die-with-parent", "--new-session", ...sysBinds, "/bin/true"]);
  if (check.status === 0) {
    const enforced: SandboxControl[] = [
      "fs-ro-inputs",
      "fs-staging-only",
      "net-deny",
      "env-scrub",
      "proc-tree-kill",
      "timeout",
      "output-limit",
    ];
    const degraded: SandboxDegradedControl[] = [];
    const scope = cachedScopeProbe(deps);
    if (scope.ok) {
      enforced.push("mem-limit", "proc-limit");
    } else {
      degraded.push(
        { control: "mem-limit", reason: "cgroup v2 memory cap unavailable: " + scope.reason },
        { control: "proc-limit", reason: "cgroup v2 pids cap unavailable: " + scope.reason },
      );
    }
    return {
      report: { platform: "linux", driver: "bwrap", enforcedControls: enforced, degradedControls: degraded },
      scope: scope.ok ? scope.host : null,
      bwrap,
    };
  }
  const reason = check.reason;
  return {
    report: {
      platform: "linux",
      driver: "none",
      enforcedControls: ["env-scrub", "proc-tree-kill", "timeout", "output-limit"],
      degradedControls: [
        { control: "fs-ro-inputs", reason },
        { control: "fs-staging-only", reason },
        { control: "net-deny", reason },
        { control: "mem-limit", reason },
        { control: "proc-limit", reason },
      ],
    },
    scope: null,
    bwrap,
  };
}

export function buildLinuxSpawn(opts: {
  runtimeExe: string;
  runtimeArgs: string[];
  entrypointLogical: string;
  scriptArgs: string[];
  attemptIn: string;
  attemptOut: string;
  attemptTmp: string;
  grant: SandboxGrant;
  env: Record<string, string>;
  probe: SandboxReport;
  /** From `probeLinuxSandbox().bwrap`. */
  bwrap: string;
  /** From `probeLinuxSandbox().scope`; null or absent runs bwrap without the cgroup caps, as before SEC-06. */
  scope?: LinuxScopeHost | null;
  /** Names the scope unit (the attempt ID). */
  attemptTag?: string;
}): SandboxSpawnSpec {
  const {
    runtimeExe,
    runtimeArgs,
    entrypointLogical,
    scriptArgs,
    attemptIn,
    attemptOut,
    attemptTmp,
    grant,
    env,
    probe,
    bwrap,
  } = opts;
  const bwrapArgs: string[] = [
    "--unshare-user-try",
    "--unshare-ipc",
    "--unshare-pid",
    "--unshare-uts",
    "--unshare-cgroup-try",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
  ];
  if (grant.network === "deny") bwrapArgs.push("--unshare-net");

  const mounted = new Set<string>();
  const addRo = (p: string) => {
    if (!fs.existsSync(p) || mounted.has(p)) return;
    mounted.add(p);
    bwrapArgs.push("--ro-bind", p, p);
  };
  for (const sys of systemRoDirs()) addRo(sys);
  for (const rt of runtimeRoots(runtimeExe)) addRo(rt);

  bwrapArgs.push(
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--ro-bind",
    attemptIn,
    "/work/in",
    "--bind",
    attemptOut,
    "/work/out",
    "--bind",
    attemptTmp,
    "/work/tmp",
    "--chdir",
    "/work/out",
  );

  const innerEnv: Record<string, string> = {
    ...env,
    PATH: "/usr/local/bin:/usr/bin:/bin:" + path.dirname(runtimeExe),
    HOME: "/work/tmp",
    TMPDIR: "/work/tmp",
    ADEPT_INPUT_DIR: "/work/in",
    ADEPT_OUTPUT_DIR: "/work/out",
    PYTHONPATH: "/work/in",
  };
  for (const [k, v] of Object.entries(innerEnv)) {
    bwrapArgs.push("--setenv", k, v);
  }

  const entrypointInContainer = "/work/in/" + entrypointLogical;
  const targetCmd = [runtimeExe, ...runtimeArgs, entrypointInContainer, ...scriptArgs];

  const usePrlimit = spawnSync("prlimit", ["--version"], { encoding: "utf8" }).status === 0;
  if (usePrlimit) {
    const cpuSec = String(Math.max(2, Math.ceil(grant.timeoutMs / 1000) + 2));
    const fsizeBytes = String(Math.max(64 * 1024 * 1024, grant.maxOutputBytes * 4));
    bwrapArgs.push("--", "prlimit", "--cpu=" + cpuSec, "--fsize=" + fsizeBytes, "--", ...targetCmd);
  } else {
    bwrapArgs.push("--", ...targetCmd);
  }

  const report: SandboxReport = {
    ...probe,
    enforcedControls:
      grant.network === "deny" ? probe.enforcedControls : probe.enforcedControls.filter(c => c !== "net-deny"),
  };

  const capped =
    opts.scope && probe.enforcedControls.includes("mem-limit") && probe.enforcedControls.includes("proc-limit");
  if (!capped) {
    return {
      command: bwrap,
      args: bwrapArgs,
      cwd: attemptOut,
      env: {},
      detached: true,
      controlViaStdin: false,
      report,
    };
  }

  // TasksMax counts threads as well as processes, plus the two bwrap processes of the wrapper.
  const tag = opts.attemptTag ?? "attempt";
  const unit = scopeUnitName(tag);
  const sliceDir = "/sys/fs/cgroup" + opts.scope!.sliceCgroup + "/" + runSliceName(unit);
  const expect = scopeLimits(grant.maxMemoryMiB, grant.maxProcesses);
  return {
    command: "systemd-run",
    args: [
      ...systemdRunScopeArgs({
        unit,
        description: scopeDescription(tag),
        maxMemoryMiB: grant.maxMemoryMiB,
        tasksMax: expect.pidsMax,
        expandFlag: opts.scope!.expandFlag,
      }),
      ...gatedScopeCommand(bwrap, bwrapArgs),
    ],
    cwd: attemptOut,
    // Only for systemd-run, which needs PATH and the user bus; bwrap starts with an empty environment, as before.
    env: { ...opts.scope!.clientEnv },
    detached: true,
    controlViaStdin: false,
    report,
    resourceScope: {
      unit,
      cgroupDir: sliceDir + "/" + unit,
      sliceDir,
      expect,
      maxMemoryMiB: grant.maxMemoryMiB,
      maxProcesses: grant.maxProcesses,
    },
  };
}
