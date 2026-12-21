import path from "node:path";
import { spawnSync } from "node:child_process";
import { ServiceError, type SandboxGrant, type SandboxReport, type ScriptRuntime } from "../../contracts/src/index.ts";
import { buildLinuxSpawn, probeLinuxSandbox, type SandboxSpawnSpec } from "./sandbox-linux.ts";
import { buildMacosSpawn, probeMacosSandbox } from "./sandbox-macos.ts";
import { buildWindowsSpawn, probeWindowsSandbox } from "./sandbox-win.ts";

export type { SandboxSpawnSpec };

export function probeSandbox(): SandboxReport {
  if (process.platform === "linux") return probeLinuxSandbox();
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
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  const res = spawnSync(cmd, [nameOrPath], { encoding: "utf8", windowsHide: true });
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
  return env;
}

export function prepareSandboxSpawn(opts: {
  runtime: ScriptRuntime;
  entrypointLogical: string;
  scriptArgs: string[];
  attemptDir: string;
  attemptIn: string;
  attemptOut: string;
  attemptTmp: string;
  grant: SandboxGrant;
  extraEnv?: Record<string, string>;
}): SandboxSpawnSpec & { runtimeInfo: { runtime: ScriptRuntime; exe: string; version: string } } {
  const rt = resolveRuntime(opts.runtime);
  const env: Record<string, string> = {
    ...buildScrubbedEnv(opts.grant),
    ...(opts.extraEnv ?? {}),
  };

  let spec: SandboxSpawnSpec | null = null;
  if (process.platform === "linux") {
    const probe = probeLinuxSandbox();
    if (probe.driver !== "none") {
      spec = buildLinuxSpawn({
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

  return { ...spec, runtimeInfo: { runtime: opts.runtime, exe: rt.exe, version: rt.version } };
}
