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

// Fails when the Python folder still needs its grant. Windows grants the files first and the folder itself last, so a
// folder that can be listed had a complete grant. Packages whose files were moved or hard-linked into site-packages
// later (uv does this) did not inherit the grant: read one file of each.
const RUNTIME_READABLE_PYTHON = [
  "import os, sys",
  "root = os.path.dirname(sys.executable)",
  "os.listdir(root)",
  "site = os.path.join(root, 'Lib', 'site-packages')",
  "for e in os.scandir(site) if os.path.isdir(site) else ():",
  "    f = e.path if e.is_file() else next((x.path for x in os.scandir(e.path) if x.is_file()), None)",
  "    if f: open(f, 'rb').close()",
].join("\n");

/** Limit of the Python probe without a grant; the helper itself stops Python after 10 s. */
const PYTHON_TIMEOUT_MS = 15_000;
/**
 * Extra time for the first grant of a Python folder. Windows rewrites the ACL of every file: 5 to 29 s were measured for
 * 41 000 files. A grant that is killed starts from the beginning the next time, so a short limit would never let it end.
 */
const GRANT_TIMEOUT_MS = 60_000;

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

/**
 * The full path of a program in PATH, or undefined. Without `$PATH:` the answer of `where.exe` starts with the program in
 * the current folder, which can be the folder of a project; no variable changes that.
 */
export function findInPath(name: string): string | undefined {
  const res = spawnSync("where.exe", ["$PATH:" + name], { encoding: "utf8", windowsHide: true });
  if (res.status !== 0) return undefined;
  return res.stdout
    .split(/\r?\n/)
    .map(s => s.trim())
    .find(Boolean);
}

// The successful Python probe proved that its runtime tree is readable in the AppContainer.
// Reapplying the inherited ACL on every attempt can outlast short job timeouts.
let probedPythonDir: string | undefined;
let cachedProbe: { helper: string | null; report: SandboxReport } | null = null;

export function resetWinSandboxCache() {
  cachedProbe = null;
  probedPythonDir = undefined;
}

/**
 * Starts Python in the AppContainer and checks its token. `timedOut` means that nothing was proven either way.
 * The Python folder is granted only when Python cannot run without it: repeating the grant rewrites the ACL of every
 * file and took longer than the whole limit on a busy computer.
 */
function verifyAppContainerPython(helper: string): { pyDir: string } | { error: string; timedOut: boolean } {
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "adept-ac-probe-"));
  try {
    const pyRaw = process.env.ADEPT_PYTHON || "python";
    const pyExe = path.isAbsolute(pyRaw) ? pyRaw : findInPath(pyRaw);
    if (!pyExe || !path.isAbsolute(pyExe)) throw new Error("Python executable not resolved");
    const pyDir = path.dirname(pyExe);
    const launch = (grant: boolean) => {
      const res = spawnSync(
        helper,
        [
          "--no-stdin-cancel",
          "--appcontainer",
          "--profile",
          PROFILE_NAME,
          "--cwd",
          tmpCwd,
          ...(grant ? ["--ro", pyDir] : []),
          "--rw",
          tmpCwd,
          // Counts from the start of Python, after the grant.
          "--timeout-ms",
          "10000",
          ...windowsEnvArgs({}, tmpCwd, true),
          "--",
          pyExe,
          "-I",
          "-c",
          grant ? PROBE_PYTHON : RUNTIME_READABLE_PYTHON + "\n" + PROBE_PYTHON,
        ],
        { encoding: "utf8", windowsHide: true, timeout: PYTHON_TIMEOUT_MS + (grant ? GRANT_TIMEOUT_MS : 0) },
      );
      if (res.status === 0 && res.stdout.includes("AC_OK")) return { pyDir };
      const timedOut = isTimeout(res) || res.status === 124;
      const error = timedOut
        ? "AppContainer Python probe timed out" + (grant ? " while granting access to the Python folder" : "")
        : (res.stderr || "AppContainer Python probe exited " + res.status).trim();
      return { error, timedOut };
    };
    const plain = launch(false);
    return "pyDir" in plain || plain.timedOut ? plain : launch(true);
  } catch (error) {
    return { error: (error as Error).message, timedOut: false };
  } finally {
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
}

function isTimeout(res: { error?: Error }): boolean {
  return (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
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
  // A timeout proves nothing: report the controls as not enforced, but probe again at the next call.
  let timedOut = isTimeout(probe);
  const answer = (result: { helper: string | null; report: SandboxReport }) => {
    if (!timedOut) cachedProbe = result;
    return result;
  };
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
    const verified = verifyAppContainerPython(helper);
    if ("pyDir" in verified) {
      probedPythonDir = verified.pyDir;
    } else {
      appContainer = false;
      appContainerError = verified.error;
      timedOut = verified.timedOut;
    }
  }

  if (jobObject && appContainer) {
    return answer({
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
    });
  }

  if (jobObject) {
    const reason = appContainerError || "AppContainer unavailable in current session";
    return answer({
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
    });
  }

  const reason = timedOut
    ? "Windows sandbox helper timed out"
    : (probe.stderr || "Win32 Job Object unavailable").trim();
  return answer({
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
  });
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
