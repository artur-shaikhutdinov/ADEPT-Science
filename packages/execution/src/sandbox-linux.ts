import * as fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { SandboxControl, SandboxDegradedControl, SandboxGrant, SandboxReport } from "../../contracts/src/index.ts";

export type SandboxSpawnSpec = {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  detached: boolean;
  controlViaStdin: boolean;
  report: SandboxReport;
};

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
  } catch {}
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

export function probeLinuxSandbox(): SandboxReport {
  const sysBinds: string[] = [];
  for (const dir of systemRoDirs()) sysBinds.push("--ro-bind", dir, dir);
  const check = spawnSync("bwrap", ["--unshare-all", "--die-with-parent", "--new-session", ...sysBinds, "/bin/true"], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (check.status === 0) {
    const hasPrlimit = spawnSync("prlimit", ["--version"], { encoding: "utf8" }).status === 0;
    const enforced: SandboxControl[] = [
      "fs-ro-inputs",
      "fs-staging-only",
      "net-deny",
      "env-scrub",
      "proc-tree-kill",
      "timeout",
      "output-limit",
    ];
    const degraded: SandboxDegradedControl[] = [
      {
        control: "mem-limit",
        reason: hasPrlimit
          ? "prlimit enforces CPU/fsize only; cgroup v2 memory cap pending"
          : "prlimit binary not available",
      },
      {
        control: "proc-limit",
        reason: hasPrlimit
          ? "prlimit enforces CPU/fsize only; cgroup v2 pids cap pending"
          : "prlimit binary not available",
      },
    ];
    return { platform: "linux", driver: "bwrap", enforcedControls: enforced, degradedControls: degraded };
  }
  const reason = (check.error?.message || check.stderr?.trim() || "bwrap check exited " + check.status).slice(0, 300);
  return {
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

  return {
    command: "bwrap",
    args: bwrapArgs,
    cwd: attemptOut,
    env: {},
    detached: true,
    controlViaStdin: false,
    report,
  };
}
