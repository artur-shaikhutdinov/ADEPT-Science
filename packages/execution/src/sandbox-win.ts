import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  digest,
  type SandboxControl,
  type SandboxDegradedControl,
  type SandboxGrant,
  type SandboxReport,
} from "../../contracts/src/index.ts";
import type { SandboxSpawnSpec } from "./sandbox-linux.ts";

// TokenIsAppContainer = 29. Verify the child token and the redirected temp
// directory inside the sandbox rather than relying on profile creation alone.
const PROBE_PYTHON = [
  "import ctypes as c, os, tempfile",
  "token = c.c_void_p()",
  "flag, size = c.c_ulong(), c.c_ulong()",
  "api = c.windll.advapi32",
  "if not api.OpenProcessToken(c.c_void_p(-1), 8, c.byref(token)): raise c.WinError()",
  "if not api.GetTokenInformation(token, 29, c.byref(flag), c.sizeof(flag), c.byref(size)): raise c.WinError()",
  "c.windll.kernel32.CloseHandle(token)",
  "if not flag.value: raise RuntimeError('AppContainer token required')",
  "with tempfile.TemporaryFile(dir=os.environ['TEMP']) as f: f.write(b'ok')",
  "print('AC_OK')",
].join("\n");

const PROFILE_NAME = "ADEPT.Science.Sandbox.v1";

// The Windows AppContainer launcher resolves LOCALAPPDATA before the
// child starts (ERROR_ENVVAR_NOT_FOUND on build 26300). Root redirected
// scratch directories in this attempt, never in the interactive user's profile.
function windowsEnvArgs(env: Record<string, string>, scratch: string, appContainer: boolean): string[] {
  const pairs = new Map<string, string>();
  const names = new Map<string, string>();
  for (const [key, value] of Object.entries(env)) {
    if (!key || /[=\0]/.test(key) || value.includes("\0")) throw new Error("Invalid Windows environment entry");
    pairs.set(key.toUpperCase(), value);
    names.set(key.toUpperCase(), key);
  }
  pairs.set("SYSTEMROOT", process.env.SystemRoot || "C:\\Windows");
  pairs.set("TEMP", scratch);
  pairs.set("TMP", scratch);
  if (appContainer) {
    pairs.set("LOCALAPPDATA", scratch);
    // Some builds rewrite TEMP and TMP without creating their target.
    fs.mkdirSync(path.join(scratch, "Packages", PROFILE_NAME, "AC", "Temp"), { recursive: true });
  }
  return [...pairs.keys()].sort().flatMap(key => ["--env", (names.get(key) ?? key) + "=" + pairs.get(key)]);
}

function findWinSandboxHelper(): string | null {
  const fromEnv = process.env.ADEPT_WIN_SANDBOX;
  if (fromEnv && fs.existsSync(fromEnv)) return path.resolve(fromEnv);

  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "adept-win-sandbox.exe"),
    path.resolve(here, "../dist/adept-win-sandbox.exe"),
    path.resolve(here, "../native/win-sandbox/target/release/adept-win-sandbox.exe"),
    path.resolve(process.cwd(), "dist/adept-win-sandbox.exe"),
    path.resolve(process.cwd(), "packages/execution/native/win-sandbox/target/release/adept-win-sandbox.exe"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  // Fallback: compile the tiny Win32 P/Invoke helper once using built-in Windows .NET csc.exe.
  const csSourceCandidates = [
    path.resolve(here, "../packages/execution/native/win-sandbox-cs/AdeptWinSandbox.cs"),
    path.resolve(here, "../native/win-sandbox-cs/AdeptWinSandbox.cs"),
    path.resolve(process.cwd(), "packages/execution/native/win-sandbox-cs/AdeptWinSandbox.cs"),
  ];
  const csSource = csSourceCandidates.find(c => fs.existsSync(c));
  const csc = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe",
  );
  if (!csSource || !fs.existsSync(csc)) return null;

  const sourceBytes = fs.readFileSync(csSource);
  const hash = digest(sourceBytes).slice(0, 16);
  const cacheDir = path.join(os.tmpdir(), "adept-win-sandbox-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const compiled = path.join(cacheDir, `adept-win-sandbox-${hash}.exe`);
  if (fs.existsSync(compiled)) return compiled;

  const tmpOut = compiled + "." + process.pid + ".tmp.exe";
  const res = spawnSync(csc, ["/nologo", "/optimize+", "/platform:x64", `/out:${tmpOut}`, csSource], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  });
  if (res.status === 0 && fs.existsSync(tmpOut)) {
    try {
      fs.renameSync(tmpOut, compiled);
    } catch {
      if (fs.existsSync(tmpOut)) fs.rmSync(tmpOut, { force: true });
    }
    if (fs.existsSync(compiled)) return compiled;
  } else if (fs.existsSync(tmpOut)) {
    fs.rmSync(tmpOut, { force: true });
  }
  return null;
}

// The successful Python probe already granted its runtime tree read/execute.
// Reapplying the inherited ACL on every attempt can outlast short job timeouts.
let probedPythonDir: string | undefined;
let cachedProbe: { helper: string | null; report: SandboxReport } | null = null;

export function resetWinSandboxCache() {
  cachedProbe = null;
  probedPythonDir = undefined;
}

export function probeWindowsSandbox(): { helper: string | null; report: SandboxReport } {
  if (cachedProbe) return cachedProbe;
  const helper = findWinSandboxHelper();
  if (!helper) {
    const reason = "Windows sandbox helper binary unavailable";
    const report: SandboxReport = {
      platform: "win32",
      driver: "none",
      enforcedControls: ["env-scrub", "timeout", "output-limit"],
      degradedControls: [
        { control: "proc-tree-kill", reason },
        { control: "mem-limit", reason },
        { control: "proc-limit", reason },
        { control: "fs-ro-inputs", reason },
        { control: "fs-staging-only", reason },
        { control: "net-deny", reason },
      ],
    };
    cachedProbe = { helper: null, report };
    return cachedProbe;
  }

  const probe = spawnSync(helper, ["--probe", "--profile", PROFILE_NAME], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  let jobObject = false;
  let appContainer = false;
  let appContainerError = "probe failed";
  if (probe.status === 0 && probe.stdout.trim()) {
    try {
      const parsed = JSON.parse(probe.stdout.trim());
      jobObject = Boolean(parsed.jobObject);
      appContainer = Boolean(parsed.appContainer);
      appContainerError = String(parsed.appContainerError || "");
    } catch {
      // Unparseable probe output: keep the defaults above, which report the sandbox as unavailable.
    }
  }

  // Verify actual Python startup in AppContainer before claiming full AppContainer enforcement.
  if (jobObject && appContainer) {
    const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "adept-ac-probe-"));
    try {
      const pyRaw = process.env.ADEPT_PYTHON || "python";
      let pyExe = pyRaw;
      if (!path.isAbsolute(pyRaw)) {
        const w = spawnSync("where.exe", [pyRaw], { encoding: "utf8", windowsHide: true });
        if (w.status === 0) {
          const first = w.stdout
            .split(/\r?\n/)
            .map(s => s.trim())
            .find(Boolean);
          if (first) pyExe = first;
        }
      }
      const pyDir = path.dirname(pyExe);
      if (!path.isAbsolute(pyExe)) throw new Error("Python executable not resolved");
      const testSpawn = spawnSync(
        helper,
        [
          "--no-stdin-cancel",
          "--appcontainer",
          "--profile",
          PROFILE_NAME,
          "--cwd",
          tmpCwd,
          "--ro",
          pyDir,
          "--rw",
          tmpCwd,
          "--timeout-ms",
          "10000",
          ...windowsEnvArgs({}, tmpCwd, true),
          "--",
          pyExe,
          "-I",
          "-c",
          PROBE_PYTHON,
        ],
        { encoding: "utf8", windowsHide: true, timeout: 15_000 },
      );
      if (testSpawn.status !== 0 || !testSpawn.stdout.includes("AC_OK")) {
        appContainer = false;
        appContainerError = (testSpawn.stderr || "AppContainer Python probe exited " + testSpawn.status).trim();
      } else {
        probedPythonDir = pyDir;
      }
    } catch (error) {
      appContainer = false;
      appContainerError = (error as Error).message;
    } finally {
      fs.rmSync(tmpCwd, { recursive: true, force: true });
    }
  }

  if (jobObject && appContainer) {
    cachedProbe = {
      helper,
      report: {
        platform: "win32",
        driver: "win-job-appcontainer",
        enforcedControls: [
          "fs-ro-inputs",
          "fs-staging-only",
          "net-deny",
          "env-scrub",
          "proc-tree-kill",
          "mem-limit",
          "proc-limit",
          "timeout",
          "output-limit",
        ],
        degradedControls: [],
      },
    };
    return cachedProbe;
  }

  if (jobObject) {
    const reason = appContainerError || "AppContainer unavailable in current session";
    cachedProbe = {
      helper,
      report: {
        platform: "win32",
        driver: "win-job",
        enforcedControls: ["env-scrub", "proc-tree-kill", "mem-limit", "proc-limit", "timeout", "output-limit"],
        degradedControls: [
          { control: "fs-ro-inputs", reason },
          { control: "fs-staging-only", reason },
          { control: "net-deny", reason },
        ],
      },
    };
    return cachedProbe;
  }

  const reason = (probe.stderr || "Win32 Job Object unavailable").trim();
  cachedProbe = {
    helper: null,
    report: {
      platform: "win32",
      driver: "none",
      enforcedControls: ["env-scrub", "timeout", "output-limit"],
      degradedControls: [
        { control: "proc-tree-kill", reason },
        { control: "mem-limit", reason },
        { control: "proc-limit", reason },
        { control: "fs-ro-inputs", reason },
        { control: "fs-staging-only", reason },
        { control: "net-deny", reason },
      ],
    },
  };
  return cachedProbe;
}

export function buildWindowsSpawn(opts: {
  runtime: "python" | "node" | "tectonic";
  runtimeExe: string;
  runtimeArgs: string[];
  entrypointLogical: string;
  scriptArgs: string[];
  attemptIn: string;
  attemptOut: string;
  attemptTmp: string;
  grant: SandboxGrant;
  env: Record<string, string>;
  helper: string;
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
    helper,
    probe,
  } = opts;

  const useAppContainer = probe.driver === "win-job-appcontainer" && grant.network === "deny";
  const entrypointFile = path.join(attemptIn, entrypointLogical);
  let executable = runtimeExe;
  if (useAppContainer && opts.runtime === "node" && process.versions.electron) {
    // Chromium rejects installation directories with a private AppContainer
    // ACE. Give this attempt a private, read-only Node runtime instead.
    const runtimeDir = path.join(path.dirname(attemptIn), "electron-runtime");
    fs.mkdirSync(runtimeDir);
    executable = path.join(runtimeDir, path.basename(runtimeExe));
    for (const name of [
      path.basename(runtimeExe),
      "icudtl.dat",
      "snapshot_blob.bin",
      "v8_context_snapshot.bin",
      "ffmpeg.dll",
    ]) {
      const source = path.join(path.dirname(runtimeExe), name);
      if (fs.existsSync(source)) fs.copyFileSync(source, path.join(runtimeDir, name), fs.constants.COPYFILE_EXCL);
    }
  }

  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const innerEnv: Record<string, string> = {
    ...env,
    // A packaged host uses the Electron executable as the Node runtime.
    ...(opts.runtime === "node" && process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    WINDIR: systemRoot,
    COMSPEC: process.env.ComSpec || path.join(systemRoot, "System32", "cmd.exe"),
    PATH: [path.dirname(executable), path.join(systemRoot, "System32"), systemRoot].join(";"),
    ADEPT_INPUT_DIR: attemptIn,
    ADEPT_OUTPUT_DIR: attemptOut,
    PYTHONPATH: attemptIn,
  };

  const helperArgs: string[] = [
    "--cwd",
    attemptOut,
    "--timeout-ms",
    String(grant.timeoutMs),
    "--max-memory-mib",
    String(grant.maxMemoryMiB),
    "--max-processes",
    String(grant.maxProcesses),
  ];

  if (useAppContainer) {
    helperArgs.push("--appcontainer", "--profile", PROFILE_NAME);
    helperArgs.push("--ro", attemptIn);
    if (opts.runtime === "python") {
      const dirs = new Set([path.dirname(executable), path.dirname(fs.realpathSync(executable))]);
      for (const dir of dirs) if (dir !== probedPythonDir) helperArgs.push("--ro", dir);
    } else if (executable !== runtimeExe) {
      helperArgs.push("--ro", path.dirname(executable));
    }
    helperArgs.push("--rw", attemptOut, "--rw", attemptTmp);
  }

  helperArgs.push(...windowsEnvArgs(innerEnv, attemptTmp, useAppContainer));
  // Node otherwise lstat()s every ancestor up to the drive root. Only the
  // frozen input directory is readable, so retain its absolute module path.
  const moduleArgs =
    useAppContainer && opts.runtime === "node" ? ["--preserve-symlinks-main", "--preserve-symlinks"] : [];
  // Electron's stdio initializer opens NUL, which can be unavailable in
  // AppContainer on Windows Server. The helper already wires up all three handles.
  if (executable !== runtimeExe) moduleArgs.unshift("--no-stdio-init");
  helperArgs.push("--", executable, ...moduleArgs, ...runtimeArgs, entrypointFile, ...scriptArgs);

  let report: SandboxReport = probe;
  if (!useAppContainer && probe.driver === "win-job-appcontainer") {
    const degradedReason = "Loopback network policy requested; AppContainer disabled for this attempt";
    const enforced: SandboxControl[] = probe.enforcedControls.filter(
      c => c !== "net-deny" && c !== "fs-ro-inputs" && c !== "fs-staging-only",
    );
    report = {
      platform: "win32",
      driver: "win-job",
      enforcedControls: enforced,
      degradedControls: [
        { control: "fs-ro-inputs", reason: degradedReason },
        { control: "fs-staging-only", reason: degradedReason },
        { control: "net-deny", reason: degradedReason },
      ],
    };
  }

  return {
    command: helper,
    args: helperArgs,
    cwd: attemptOut,
    env: {},
    detached: false,
    controlViaStdin: true,
    report,
  };
}
