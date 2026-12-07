import * as fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { SandboxControl, SandboxGrant, SandboxReport } from "../../contracts/src/index.ts";
import type { SandboxSpawnSpec } from "./sandbox-linux.ts";

function sbEscape(p: string): string {
  return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function realOrAbs(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function runtimePrefixes(runtimeExe: string): string[] {
  const out = new Set<string>();
  const add = (exe: string) => {
    const dir = path.dirname(exe);
    const parent = path.dirname(dir);
    const prefix = path.basename(dir) === "bin" && parent !== "/" ? parent : dir;
    if (prefix !== "/" && prefix !== "/Users" && prefix !== "/private/tmp") out.add(prefix);
  };
  add(path.resolve(runtimeExe));
  add(realOrAbs(runtimeExe));
  return [...out];
}

export function probeMacosSandbox(): SandboxReport {
  const check = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (check.status === 0) {
    return {
      platform: "darwin",
      driver: "seatbelt",
      enforcedControls: [
        "fs-ro-inputs",
        "fs-staging-only",
        "net-deny",
        "env-scrub",
        "proc-tree-kill",
        "timeout",
        "output-limit",
      ],
      degradedControls: [
        { control: "mem-limit", reason: "macOS Seatbelt enforces FS/network; memory cap is advisory" },
        { control: "proc-limit", reason: "macOS process limit is enforced via process-group supervisor" },
      ],
    };
  }
  const reason = (check.error?.message || check.stderr?.trim() || "sandbox-exec unavailable").slice(0, 300);
  return {
    platform: "darwin",
    driver: "none",
    enforcedControls: ["env-scrub", "proc-tree-kill", "timeout", "output-limit"],
    degradedControls: [
      { control: "fs-ro-inputs", reason },
      { control: "fs-staging-only", reason },
      { control: "net-deny", reason },
    ],
  };
}

export function buildMacosSpawn(opts: {
  runtimeExe: string;
  runtimeArgs: string[];
  entrypointLogical: string;
  scriptArgs: string[];
  attemptDir: string;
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
    attemptDir,
    attemptIn,
    attemptOut,
    attemptTmp,
    grant,
    env,
    probe,
  } = opts;
  const realIn = realOrAbs(attemptIn);
  const realOut = realOrAbs(attemptOut);
  const realTmp = realOrAbs(attemptTmp);

  const roSubpaths = new Set<string>([
    "/usr",
    "/bin",
    "/sbin",
    "/System",
    "/Library",
    "/dev",
    "/private/var/db",
    "/private/etc",
    "/opt/homebrew",
    "/usr/local",
    realIn,
    ...runtimePrefixes(runtimeExe),
  ]);

  const roRules = [...roSubpaths].map(p => `  (subpath "${sbEscape(p)}")`).join("\n");
  const netRule =
    grant.network === "loopback"
      ? `(allow network-outbound (remote ip "localhost:*"))\n(allow network-inbound (local ip "localhost:*"))\n(allow network-bind (local ip "localhost:*"))`
      : `(deny network*)`;

  const profile = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec process-fork)",
    "(allow process-info* (target same-sandbox))",
    "(allow signal (target same-sandbox))",
    "(allow sysctl-read mach-lookup ipc-posix-shm*)",
    "(allow file-read-metadata)",
    '(allow file-read* (literal "/"))',
    "(allow file-read*",
    roRules + ")",
    "(allow file-read* file-write*",
    `  (subpath "${sbEscape(realOut)}")`,
    `  (subpath "${sbEscape(realTmp)}")`,
    '  (literal "/dev/null"))',
    netRule,
  ].join("\n");

  const profilePath = path.join(attemptDir, "policy.sb");
  fs.writeFileSync(profilePath, profile, { mode: 0o600 });

  const entrypointFile = path.join(realIn, entrypointLogical);
  const innerEnv: Record<string, string> = {
    ...env,
    PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin:" + path.dirname(runtimeExe),
    HOME: realTmp,
    TMPDIR: realTmp,
    ADEPT_INPUT_DIR: realIn,
    ADEPT_OUTPUT_DIR: realOut,
    PYTHONPATH: realIn,
  };

  const enforced: SandboxControl[] =
    grant.network === "deny"
      ? probe.enforcedControls
      : probe.enforcedControls.filter(c => c !== "net-deny");

  return {
    command: "/usr/bin/sandbox-exec",
    args: ["-f", profilePath, runtimeExe, ...runtimeArgs, entrypointFile, ...scriptArgs],
    cwd: realOut,
    env: innerEnv,
    detached: true,
    controlViaStdin: false,
    report: { ...probe, enforcedControls: enforced },
  };
}
