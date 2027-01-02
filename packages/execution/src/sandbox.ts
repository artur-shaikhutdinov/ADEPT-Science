import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  ServiceError,
  type SandboxControl,
  type SandboxGrant,
  type SandboxReport,
  type ScriptRuntime,
} from "../../contracts/src/index.ts";
import { buildLinuxSpawn, probeLinuxSandbox, type SandboxSpawnSpec } from "./sandbox-linux.ts";
import { buildMacosSpawn, probeMacosSandbox } from "./sandbox-macos.ts";
import { buildWindowsSpawn, findInPath, probeWindowsSandbox } from "./sandbox-win.ts";

export type { SandboxSpawnSpec };

export function probeSandbox(): SandboxReport {
  if (process.platform === "linux") return probeLinuxSandbox().report;
  if (process.platform === "darwin") return probeMacosSandbox();
  if (process.platform === "win32") return probeWindowsSandbox().report;
  return {
    platform: process.platform,
    driver: "none",
    enforcedControls: ["env-scrub", "timeout", "output-limit"],
    degradedControls: [
      { control: "fs-ro-inputs", reason: "Unsupported OS sandbox platform" },
      { control: "fs-staging-only", reason: "Unsupported OS sandbox platform" },
      { control: "net-deny", reason: "Unsupported OS sandbox platform" },
    ],
  };
}

export function resolveRuntime(runtime: ScriptRuntime): { exe: string; baseArgs: string[]; version: string } {
  if (runtime === "node") {
    return { exe: process.execPath, baseArgs: [], version: process.version };
  }
  const configured = process.env.ADEPT_PYTHON || "python";
  const exe = resolveExecutablePath(configured);
  const ver = spawnSync(exe, ["--version"], { encoding: "utf8", windowsHide: true });
  const version = (ver.stdout || ver.stderr || "unknown").trim();
  // -s: ignore user site-packages; allow explicit sandbox-provided PYTHONPATH=/work/in for multi-file frozen imports.
  return { exe, baseArgs: ["-s", "-X", "utf8", "-u"], version };
}

function resolveExecutablePath(nameOrPath: string): string {
  if (path.isAbsolute(nameOrPath)) return nameOrPath;
  if (process.platform === "win32") return findInPath(nameOrPath) ?? nameOrPath;
  const res = spawnSync("which", [nameOrPath], { encoding: "utf8" });
  if (res.status === 0) {
    const first = res.stdout
      .split(/\r?\n/)
      .map(s => s.trim())
      .find(Boolean);
    if (first) return first;
  }
  return nameOrPath;
}

export function buildScrubbedEnv(grant: SandboxGrant): Record<string, string> {
  const env: Record<string, string> = {
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONNOUSERSITE: "1",
    LANG: "C.UTF-8",
  };
  for (const key of grant.allowEnv) {
    const val = process.env[key];
    if (typeof val === "string") env[key] = val;
  }
  // BLAS/OpenMP pools start one thread per CPU. On Linux every thread counts against the task cap (SEC-06), and a
  // fixed pool size also keeps floating-point reduction order the same across machines.
  const threads = String(threadPoolSize(grant.maxProcesses));
  for (const key of THREAD_POOL_ENV) {
    if (!(key in env)) env[key] = threads;
  }
  return env;
}

/** Thread-pool variables set in every sandbox unless the grant passes the host's own value through `allowEnv`. */
export const THREAD_POOL_ENV = ["OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_MAX_THREADS"];

export function threadPoolSize(maxProcesses: number, cpus = os.availableParallelism()): number {
  return Math.max(1, Math.min(cpus, Math.floor(maxProcesses / 2)));
}

/** Fails closed when the grant requires a control that this platform does not enforce for the run (SEC-06). */
export function assertRequiredControls(grant: SandboxGrant, report: SandboxReport) {
  const required: SandboxControl[] = grant.requiredControls ?? [];
  const missing = required.filter(c => !report.enforcedControls.includes(c));
  if (missing.length) {
    throw new ServiceError("SANDBOX_DENIED", "Required sandbox controls not enforced: " + missing.join(", "), report);
  }
}

type RuntimeOptions = {
  entrypointLogical: string;
  scriptArgs: string[];
  attemptDir: string;
  attemptIn: string;
  attemptOut: string;
  attemptTmp: string;
  grant: SandboxGrant;
  extraEnv?: Record<string, string>;
  /** Names the Linux resource scope (the attempt ID). */
  attemptTag?: string;
};

export function prepareSandboxSpawn(opts: RuntimeOptions & { runtime: ScriptRuntime }) {
  return prepareRuntime(opts, resolveRuntime(opts.runtime));
}

// Use the frozen dependency snapshot in the input directory, never system site-packages.
export function prepareKernelSandbox(opts: RuntimeOptions, exe: string, version: string) {
  if (!opts.grant.requireOsSandbox || opts.grant.network !== "deny") throw Error("Kernel isolation required");
  return prepareRuntime(
    { ...opts, runtime: "python" as const },
    { exe, version, baseArgs: ["-S", "-s", "-X", "utf8", "-u"] },
  );
}

// Internal only. Never expose executable paths on the script RPC.
export function prepareLeanSandbox(opts: RuntimeOptions, exe: string, version: string) {
  if (!opts.grant.requireOsSandbox || opts.grant.network !== "deny") throw new Error("Lean requires isolation");
  return prepareRuntime({ ...opts, runtime: "lean" as const }, { exe, version, baseArgs: ["--json", "-j1"] });
}

export function prepareLeanAuditSandbox(opts: RuntimeOptions, exe: string, version: string) {
  if (!opts.grant.requireOsSandbox || opts.grant.network !== "deny") throw new Error("Lean requires isolation");
  return prepareRuntime({ ...opts, runtime: "lean" as const }, { exe, version, baseArgs: ["-j1", "--run"] });
}

export function prepareLakeSandbox(opts: RuntimeOptions, exe: string, version: string, windowsCompiler?: string) {
  if (!opts.grant.requireOsSandbox || opts.grant.network !== "deny") throw Error("Lake requires isolation");
  return prepareRuntime(
    { ...opts, runtime: "lean" as const },
    { exe, version, baseArgs: windowsCompiler ? ["env", windowsCompiler, "-j1", "--run"] : ["lean"] },
  );
}

export function prepareNativeKernelSandbox(opts: RuntimeOptions, runtime: "r" | "julia", exe: string, version: string) {
  if (!opts.grant.requireOsSandbox || opts.grant.network !== "deny") throw Error("Kernel isolation required");
  const baseArgs =
    runtime === "julia"
      ? ["--startup-file=no", "--compiled-modules=no", "--compile=min"]
      : ["--vanilla", "--no-echo", "-f"];
  return prepareRuntime({ ...opts, runtime }, { exe, version, baseArgs });
}
function prepareRuntime<T extends ScriptRuntime | "lean" | "r" | "julia">(
  opts: RuntimeOptions & { runtime: T },
  rt: ReturnType<typeof resolveRuntime>,
): SandboxSpawnSpec & { runtimeInfo: { runtime: T; exe: string; version: string } } {
  const env: Record<string, string> = {
    ...buildScrubbedEnv(opts.grant),
    ...(opts.extraEnv ?? {}),
  };

  let spec: SandboxSpawnSpec | null = null;
  if (process.platform === "linux") {
    const { report: probe, scope, bwrap } = probeLinuxSandbox();
    if (probe.driver !== "none") {
      spec = buildLinuxSpawn({
        scope,
        bwrap,
        attemptTag: opts.attemptTag ?? path.basename(opts.attemptDir),
        runtimeExe: rt.exe,
        runtimeArgs: rt.baseArgs,
        entrypointLogical: opts.entrypointLogical,
        scriptArgs: opts.scriptArgs,
        attemptIn: opts.attemptIn,
        attemptOut: opts.attemptOut,
        attemptTmp: opts.attemptTmp,
        grant: opts.grant,
        env,
        probe,
      });
    } else if (opts.grant.requireOsSandbox) {
      throw new ServiceError("SANDBOX_DENIED", "Linux OS sandbox (bwrap) is unavailable", probe);
    }
  } else if (process.platform === "darwin") {
    const probe = probeMacosSandbox();
    if (probe.driver !== "none") {
      spec = buildMacosSpawn({
        runtimeExe: rt.exe,
        runtimeArgs: rt.baseArgs,
        entrypointLogical: opts.entrypointLogical,
        scriptArgs: opts.scriptArgs,
        attemptDir: opts.attemptDir,
        attemptIn: opts.attemptIn,
        attemptOut: opts.attemptOut,
        attemptTmp: opts.attemptTmp,
        grant: opts.grant,
        env,
        probe,
      });
    } else if (opts.grant.requireOsSandbox) {
      throw new ServiceError("SANDBOX_DENIED", "macOS OS sandbox (sandbox-exec) is unavailable", probe);
    }
  } else if (process.platform === "win32") {
    const { helper, report } = probeWindowsSandbox();
    if (helper && report.driver !== "none") {
      spec = buildWindowsSpawn({
        runtime: opts.runtime,
        runtimeExe: rt.exe,
        runtimeArgs: rt.baseArgs,
        entrypointLogical: opts.entrypointLogical,
        scriptArgs: opts.scriptArgs,
        attemptIn: opts.attemptIn,
        attemptOut: opts.attemptOut,
        attemptTmp: opts.attemptTmp,
        grant: opts.grant,
        env,
        helper,
        probe: report,
      });
    } else if (opts.grant.requireOsSandbox) {
      throw new ServiceError("SANDBOX_DENIED", "Windows OS sandbox helper is unavailable", report);
    }
  }

  if (!spec) {
    if (opts.grant.requireOsSandbox) {
      throw new ServiceError("SANDBOX_DENIED", "OS sandbox required but unavailable on " + process.platform);
    }
    const entrypointFile = path.join(opts.attemptIn, opts.entrypointLogical);
    spec = {
      command: rt.exe,
      args: [...rt.baseArgs, entrypointFile, ...opts.scriptArgs],
      cwd: opts.attemptOut,
      env: {
        ...env,
        PATH: process.env.PATH || "",
        TEMP: opts.attemptTmp,
        TMP: opts.attemptTmp,
        TMPDIR: opts.attemptTmp,
        ADEPT_INPUT_DIR: opts.attemptIn,
        ADEPT_OUTPUT_DIR: opts.attemptOut,
      },
      detached: process.platform !== "win32",
      controlViaStdin: false,
      report: probeSandbox(),
    };
  }

  assertRequiredControls(opts.grant, spec.report);
  return { ...spec, runtimeInfo: { runtime: opts.runtime, exe: rt.exe, version: rt.version } };
}
