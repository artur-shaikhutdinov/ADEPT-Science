import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { probeLinuxSandbox } from "./sandbox-linux.ts";
import { probeMacosSandbox } from "./sandbox-macos.ts";
import { findInPath, probeWindowsSandbox } from "./sandbox-win.ts";

/**
 * OS-sandboxed read-only `git` execution engine (#53, Part 2A).
 *
 * Runs read-only git inspection (`config --list`, `status`, `diff`, `rev-parse`, `ls-files`)
 * for untrusted project directories inside the host OS sandbox (`bwrap` on Linux, `sandbox-exec`
 * on macOS, AppContainer + Job Object on Windows) with read-only access to the project tree and
 * no network access, layered on top of SEC-04 `GIT_CONFIG_COUNT` hardening as defense-in-depth.
 */

export type GitSandboxMode = "off" | "required";
export type GitSandboxDriver = "none" | "bwrap" | "seatbelt" | "win-job-appcontainer";

export type GitSandboxProbeResult = {
  available: boolean;
  driver: GitSandboxDriver;
  reason?: string;
  gitExe?: string;
  bwrap?: string;
  winHelper?: string;
  gitRuntimeRoDirs?: string[];
};

export type GitSandboxSpawnSpec = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  driver: GitSandboxDriver;
  /** Extra outer Node timeout headroom when Windows performs a first-time `--ro`/`--rw` ACL grant. */
  timeoutHeadroomMs?: number;
  /** Called after spawn completes so Windows single-grant caches only record non-timed-out grants. */
  onSpawnComplete?: (timedOut: boolean) => void;
};

const WIN_PROFILE_NAME = "ADEPT.Science.Sandbox.v1";
const MAX_GRANTED_WIN_RO_DIRS = 128;
const MAX_GITFILE_BYTES = 4096;
const WIN_FIRST_GRANT_HEADROOM_MS = 15_000;
const DEFAULT_SANDBOX_TIMEOUT_MS = 8000;

let cachedProbe: GitSandboxProbeResult | null = null;
let winScratchDir: string | null = null;
let winScratchGranted = false;
const grantedWinRoDirs = new Set<string>();

function normalizeKey(p: string): string {
  try {
    const real = fs.realpathSync.native(p);
    return process.platform === "win32" ? real.toLowerCase() : real;
  } catch {
    const abs = path.resolve(p);
    return process.platform === "win32" ? abs.toLowerCase() : abs;
  }
}

function realOrAbs(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** Whether `dir` has already received its one-time Windows AppContainer read-only grant in this process. */
export function isWinGitRoPathGranted(dir: string): boolean {
  return grantedWinRoDirs.has(normalizeKey(dir));
}

function recordWinRoGranted(dirs: string[]): void {
  for (const dir of dirs) {
    const key = normalizeKey(dir);
    if (grantedWinRoDirs.has(key)) {
      grantedWinRoDirs.delete(key);
    } else if (grantedWinRoDirs.size >= MAX_GRANTED_WIN_RO_DIRS) {
      const oldest = grantedWinRoDirs.keys().next().value;
      if (oldest !== undefined) grantedWinRoDirs.delete(oldest);
    }
    grantedWinRoDirs.add(key);
  }
}

/** Clears the cached git sandbox probe and Windows single-grant tracking (for tests). */
export function resetGitSandboxCache(): void {
  cachedProbe = null;
  winScratchGranted = false;
  grantedWinRoDirs.clear();
}

function ensureWinGitScratchDir(): string {
  if (winScratchDir && fs.existsSync(winScratchDir)) return winScratchDir;
  const dir = path.join(os.tmpdir(), `adept-git-ac-${process.pid}-${randomBytes(6).toString("hex")}`);
  fs.mkdirSync(path.join(dir, "Packages", WIN_PROFILE_NAME, "AC", "Temp"), { recursive: true });
  winScratchDir = dir;
  winScratchGranted = false;
  process.once("exit", () => {
    try {
      if (winScratchDir) fs.rmSync(winScratchDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of the ephemeral empty AppContainer scratch folder at process exit.
    }
  });
  return dir;
}

function isBroadMountRoot(dir: string): boolean {
  const normalized = dir.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  if (normalized === "/") return true;
  if (/^[a-zA-Z]:$/.test(normalized)) return true;
  const lower = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  return (
    lower === "/home" ||
    lower === "/users" ||
    lower === "/root" ||
    lower === "/tmp" ||
    lower === "/var" ||
    lower === "/private" ||
    lower === "/private/tmp" ||
    lower === "/private/var" ||
    lower === "c:/users" ||
    lower === "c:/windows"
  );
}

function isPathWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function collapseNestedDirs(dirs: string[]): string[] {
  const unique = [...new Set(dirs.map(realOrAbs))];
  unique.sort((a, b) => a.length - b.length);
  const kept: string[] = [];
  for (const candidate of unique) {
    if (kept.some(existing => isPathWithin(existing, candidate))) continue;
    kept.push(candidate);
  }
  return kept;
}

/**
 * Resolves the minimal read-only mount set needed for `git -C <canonicalRoot>` to inspect a
 * repository (including subdirectories and linked worktrees whose `.git` file points outside).
 */
export function resolveGitMountDirs(canonicalRoot: string): { repoRoot: string | null; roDirs: string[] } {
  const realRoot = realOrAbs(canonicalRoot);
  let cur = realRoot;
  let repoRoot: string | null = null;
  let dotGitStat: fs.Stats | null = null;

  for (;;) {
    const dotGit = path.join(cur, ".git");
    try {
      const stat = fs.lstatSync(dotGit);
      if (!stat.isSymbolicLink()) {
        repoRoot = cur;
        dotGitStat = stat;
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (!repoRoot || !dotGitStat) {
    return { repoRoot: null, roDirs: [realRoot] };
  }

  const dirs: string[] = [isBroadMountRoot(repoRoot) ? realRoot : repoRoot];
  if (dotGitStat.isFile() && dotGitStat.size <= MAX_GITFILE_BYTES) {
    try {
      const raw = fs.readFileSync(path.join(repoRoot, ".git"), "utf8");
      const firstLine = raw.split(/\r?\n/, 1)[0] ?? "";
      const match = /^gitdir:\s*(.+?)\s*$/.exec(firstLine);
      if (match) {
        const gitDir = realOrAbs(path.resolve(repoRoot, match[1]));
        if (!isBroadMountRoot(gitDir) && fs.existsSync(gitDir)) {
          dirs.push(gitDir);
          const commonDirFile = path.join(gitDir, "commondir");
          if (fs.existsSync(commonDirFile)) {
            const rawCommon = fs.readFileSync(commonDirFile, "utf8").trim();
            if (rawCommon) {
              const commonDir = realOrAbs(path.resolve(gitDir, rawCommon));
              if (!isBroadMountRoot(commonDir) && fs.existsSync(commonDir)) {
                dirs.push(commonDir);
              }
            }
          }
        }
      }
    } catch {
      // Unreadable gitfile: mount only the repo root; git itself will report any repository error.
    }
  }

  return { repoRoot, roDirs: collapseNestedDirs(dirs) };
}

function resolveWindowsGitExe(): string | null {
  const found = findInPath("git");
  if (!found) return null;
  const resolved = path.resolve(found);
  // Prefer direct ucrt64/mingw64 git.exe over the extra cmd\git.exe wrapper hop.
  if (path.basename(path.dirname(resolved)).toLowerCase() === "cmd") {
    const installRoot = path.dirname(path.dirname(resolved));
    for (const rel of [path.join("ucrt64", "bin", "git.exe"), path.join("mingw64", "bin", "git.exe")]) {
      const direct = path.join(installRoot, rel);
      if (fs.existsSync(direct)) return direct;
    }
  }
  return resolved;
}

function isPosixExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function resolvePosixGitExe(): string {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir.startsWith("/") || dir.includes("=")) continue;
    const candidate = path.posix.join(dir, "git");
    if (isPosixExecutable(candidate)) return candidate;
  }
  return "/usr/bin/git";
}

function addPrefixIfSafe(target: string, out: Set<string>): void {
  const real = realOrAbs(target);
  const dir = path.dirname(real);
  const parent = path.dirname(dir);
  const prefix = path.basename(dir) === "bin" && parent !== "/" ? parent : dir;
  if (!isBroadMountRoot(prefix) && fs.existsSync(prefix)) out.add(prefix);
}

function resolvePosixGitRuntimeDirs(gitExe: string): string[] {
  const out = new Set<string>();
  addPrefixIfSafe(gitExe, out);
  const execRes = spawnSync(gitExe, ["--exec-path"], {
    encoding: "utf8",
    timeout: 5000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_TERMINAL_PROMPT: "0" },
  });
  if (execRes.status === 0 && execRes.stdout.trim()) {
    const execDir = realOrAbs(execRes.stdout.trim());
    // e.g. /Applications/Xcode.app/Contents/Developer/usr/libexec/git-core -> mount Developer or usr prefix
    let prefix = execDir;
    for (let i = 0; i < 2; i++) {
      const parent = path.dirname(prefix);
      if (
        path.basename(prefix) === "git-core" ||
        path.basename(prefix) === "libexec" ||
        path.basename(prefix) === "lib"
      ) {
        if (!isBroadMountRoot(parent)) prefix = parent;
      }
    }
    if (!isBroadMountRoot(prefix) && fs.existsSync(prefix)) out.add(prefix);
  }
  return collapseNestedDirs([...out]);
}

function linuxSystemRoDirs(): string[] {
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
    "/etc/gitconfig",
  ];
  return candidates.filter(p => fs.existsSync(p));
}

function buildConfigEnvMap(configEntries: Array<[string, string]>): Record<string, string> {
  // Always add safe.directory=* inside the OS sandbox to prevent user-namespace / AppContainer SID
  // ownership mismatches while SEC-04 driver blanking and OS read-only/no-net enforcement stay active.
  const allEntries: Array<[string, string]> = [...configEntries, ["safe.directory", "*"]];
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_COUNT: String(allEntries.length),
  };
  allEntries.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

export function buildLinuxGitSandboxSpec(opts: {
  bwrap: string;
  gitExe: string;
  realRoot: string;
  roDirs: string[];
  gitArgs: string[];
  configEntries: Array<[string, string]>;
  gitRuntimeRoDirs?: string[];
  systemRoDirs?: string[];
}): GitSandboxSpawnSpec {
  const { bwrap, gitExe, realRoot, roDirs, gitArgs, configEntries } = opts;
  const args: string[] = [
    "--unshare-user-try",
    "--unshare-ipc",
    "--unshare-pid",
    "--unshare-uts",
    "--unshare-cgroup-try",
    "--unshare-net",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
  ];

  const mounted = new Set<string>();
  const addRo = (dir: string) => {
    if (mounted.has(dir)) return;
    mounted.add(dir);
    args.push("--ro-bind", dir, dir);
  };

  for (const sys of opts.systemRoDirs ?? linuxSystemRoDirs()) addRo(sys);
  for (const rt of opts.gitRuntimeRoDirs ?? []) addRo(rt);

  // Mount ephemeral tmpfs BEFORE project ro-binds so temp repos under /tmp mount cleanly
  // while hiding every sibling file in host /tmp.
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/work-home");

  for (const dir of roDirs) addRo(dir);
  args.push("--chdir", realRoot);

  const innerEnv: Record<string, string> = {
    PATH: `/usr/local/bin:/usr/bin:/bin:${path.posix.dirname(gitExe)}`,
    HOME: "/work-home",
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    ...buildConfigEnvMap(configEntries),
  };
  for (const [k, v] of Object.entries(innerEnv)) {
    args.push("--setenv", k, v);
  }
  args.push("--", gitExe, ...gitArgs);

  return {
    command: bwrap,
    args,
    cwd: realRoot,
    env: {},
    driver: "bwrap",
  };
}

function sbEscape(p: string): string {
  return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function buildMacosGitSandboxProfile(opts: { roDirs: string[]; gitRuntimeRoDirs?: string[] }): string {
  const roSubpaths = new Set<string>([
    "/usr",
    "/bin",
    "/sbin",
    "/System",
    "/Library",
    "/dev",
    "/private/var/db",
    "/private/var/select",
    "/private/etc",
    "/opt/homebrew",
    "/usr/local",
    ...(opts.gitRuntimeRoDirs ?? []),
    ...opts.roDirs,
  ]);
  const roRules = [...roSubpaths].map(p => `  (subpath "${sbEscape(p)}")`).join("\n");
  return [
    "(version 1)",
    "(deny default)",
    "(allow process-exec process-fork)",
    "(allow process-info* (target same-sandbox))",
    "(allow signal (target same-sandbox))",
    "(allow sysctl-read mach-lookup ipc-posix-shm*)",
    "(allow file-read-metadata)",
    '(allow file-read* (literal "/"))',
    "(allow file-read*",
    `${roRules})`,
    '(allow file-read* file-write* (literal "/dev/null"))',
    "(deny network*)",
  ].join("\n");
}

export function buildMacosGitSandboxSpec(opts: {
  gitExe: string;
  realRoot: string;
  roDirs: string[];
  gitArgs: string[];
  configEntries: Array<[string, string]>;
  gitRuntimeRoDirs?: string[];
}): GitSandboxSpawnSpec {
  const profile = buildMacosGitSandboxProfile({
    roDirs: opts.roDirs,
    gitRuntimeRoDirs: opts.gitRuntimeRoDirs,
  });
  const env: NodeJS.ProcessEnv = {
    PATH: `/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin:${path.posix.dirname(opts.gitExe)}`,
    HOME: "/var/empty",
    TMPDIR: "/dev/null",
    LANG: "C.UTF-8",
    ...buildConfigEnvMap(opts.configEntries),
  };
  return {
    command: "/usr/bin/sandbox-exec",
    args: ["-p", profile, opts.gitExe, ...opts.gitArgs],
    cwd: opts.realRoot,
    env,
    driver: "seatbelt",
  };
}

function sortedWindowsEnvArgs(env: Record<string, string>): string[] {
  const pairs = new Map<string, string>();
  const names = new Map<string, string>();
  for (const [key, value] of Object.entries(env)) {
    if (!key || /[=\0]/.test(key) || value.includes("\0")) {
      throw new Error("Invalid Windows sandbox environment entry");
    }
    const upper = key.toUpperCase();
    pairs.set(upper, value);
    names.set(upper, key);
  }
  return [...pairs.keys()].sort().flatMap(upper => ["--env", `${names.get(upper) ?? upper}=${pairs.get(upper)}`]);
}

export function buildWindowsGitSandboxSpec(opts: {
  helper: string;
  gitExe: string;
  realRoot: string;
  roDirs: string[];
  gitArgs: string[];
  configEntries: Array<[string, string]>;
  timeoutMs?: number;
  scratchDir?: string;
  scratchAlreadyGranted?: boolean;
  isRoGranted?: (dir: string) => boolean;
  onGranted?: (roDirs: string[], scratchGrantedNow: boolean) => void;
}): GitSandboxSpawnSpec {
  const scratch = opts.scratchDir ?? ensureWinGitScratchDir();
  const isGranted = opts.isRoGranted ?? isWinGitRoPathGranted;
  const scratchAlreadyGranted = opts.scratchAlreadyGranted ?? winScratchGranted;
  const ungrantedRo = opts.roDirs.filter(dir => !isGranted(dir));
  const needsScratchGrant = !scratchAlreadyGranted;
  const timeoutMs = opts.timeoutMs !== undefined && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_SANDBOX_TIMEOUT_MS;

  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const innerEnv: Record<string, string> = {
    SYSTEMROOT: systemRoot,
    WINDIR: systemRoot,
    PATH: [path.win32.dirname(opts.gitExe), path.win32.join(systemRoot, "System32"), systemRoot].join(";"),
    TEMP: scratch,
    TMP: scratch,
    LOCALAPPDATA: scratch,
    HOME: scratch,
    USERPROFILE: scratch,
    ...buildConfigEnvMap(opts.configEntries),
  };

  const args: string[] = [
    "--no-stdin-cancel",
    "--appcontainer",
    "--profile",
    WIN_PROFILE_NAME,
    "--cwd",
    opts.realRoot,
    "--timeout-ms",
    String(timeoutMs),
    "--max-memory-mib",
    "512",
    "--max-processes",
    "32",
  ];
  for (const dir of ungrantedRo) args.push("--ro", dir);
  if (needsScratchGrant) args.push("--rw", scratch);
  args.push(...sortedWindowsEnvArgs(innerEnv));
  args.push("--", opts.gitExe, ...opts.gitArgs);

  const hasNewGrants = ungrantedRo.length > 0 || needsScratchGrant;
  return {
    command: opts.helper,
    args,
    cwd: opts.realRoot,
    env: {},
    driver: "win-job-appcontainer",
    ...(hasNewGrants ? { timeoutHeadroomMs: WIN_FIRST_GRANT_HEADROOM_MS } : {}),
    onSpawnComplete: (timedOut: boolean) => {
      if (timedOut) return;
      if (opts.onGranted) {
        opts.onGranted(ungrantedRo, needsScratchGrant);
      } else {
        if (ungrantedRo.length > 0) recordWinRoGranted(ungrantedRo);
        if (needsScratchGrant) winScratchGranted = true;
      }
    },
  };
}

function isSpawnTimeout(res: { status: number | null; error?: Error }): boolean {
  return (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || res.status === 124;
}

/**
 * Probes whether the OS sandbox can execute read-only `git` on this machine.
 * Result is cached per process unless the probe timed out.
 */
export function probeGitSandbox(): GitSandboxProbeResult {
  if (cachedProbe) return cachedProbe;

  if (process.platform === "linux") {
    const linux = probeLinuxSandbox();
    if (linux.report.driver !== "bwrap") {
      const reason = linux.report.degradedControls[0]?.reason || "Linux bwrap sandbox unavailable";
      cachedProbe = { available: false, driver: "none", reason };
      return cachedProbe;
    }
    const gitExe = resolvePosixGitExe();
    const gitRuntimeRoDirs = resolvePosixGitRuntimeDirs(gitExe);
    const spec = buildLinuxGitSandboxSpec({
      bwrap: linux.bwrap,
      gitExe,
      realRoot: "/tmp",
      roDirs: [],
      gitArgs: ["--version"],
      configEntries: [],
      gitRuntimeRoDirs,
    });
    const res = spawnSync(spec.command, spec.args, {
      encoding: "utf8",
      timeout: 5000,
      env: spec.env,
    });
    if (res.status === 0 && res.stdout.includes("git version")) {
      cachedProbe = {
        available: true,
        driver: "bwrap",
        gitExe,
        bwrap: linux.bwrap,
        gitRuntimeRoDirs,
      };
      return cachedProbe;
    }
    const reason = (res.error?.message || res.stderr?.trim() || `bwrap git probe exited ${res.status}`).slice(0, 300);
    const result: GitSandboxProbeResult = { available: false, driver: "none", reason };
    if (!isSpawnTimeout(res)) cachedProbe = result;
    return result;
  }

  if (process.platform === "darwin") {
    const mac = probeMacosSandbox();
    if (mac.driver !== "seatbelt") {
      const reason = mac.degradedControls[0]?.reason || "macOS sandbox-exec unavailable";
      cachedProbe = { available: false, driver: "none", reason };
      return cachedProbe;
    }
    const gitExe = resolvePosixGitExe();
    const gitRuntimeRoDirs = resolvePosixGitRuntimeDirs(gitExe);
    const spec = buildMacosGitSandboxSpec({
      gitExe,
      realRoot: "/tmp",
      roDirs: [],
      gitArgs: ["--version"],
      configEntries: [],
      gitRuntimeRoDirs,
    });
    const res = spawnSync(spec.command, spec.args, {
      encoding: "utf8",
      timeout: 5000,
      env: spec.env,
    });
    if (res.status === 0 && res.stdout.includes("git version")) {
      cachedProbe = {
        available: true,
        driver: "seatbelt",
        gitExe,
        gitRuntimeRoDirs,
      };
      return cachedProbe;
    }
    const reason = (res.error?.message || res.stderr?.trim() || `sandbox-exec git probe exited ${res.status}`).slice(
      0,
      300,
    );
    const result: GitSandboxProbeResult = { available: false, driver: "none", reason };
    if (!isSpawnTimeout(res)) cachedProbe = result;
    return result;
  }

  if (process.platform === "win32") {
    const win = probeWindowsSandbox();
    if (!win.helper || win.report.driver !== "win-job-appcontainer") {
      const reason = win.report.degradedControls[0]?.reason || "Windows AppContainer sandbox unavailable";
      cachedProbe = { available: false, driver: "none", reason };
      return cachedProbe;
    }
    const gitExe = resolveWindowsGitExe();
    if (!gitExe) {
      cachedProbe = { available: false, driver: "none", reason: "git executable not found on PATH" };
      return cachedProbe;
    }
    const scratch = ensureWinGitScratchDir();
    const tryGitVersion = (grantGitRuntime: boolean) => {
      const gitRoot = path.dirname(path.dirname(gitExe));
      const spec = buildWindowsGitSandboxSpec({
        helper: win.helper!,
        gitExe,
        realRoot: scratch,
        roDirs: grantGitRuntime ? [gitRoot] : [],
        gitArgs: ["--version"],
        configEntries: [],
        timeoutMs: 8000,
        scratchDir: scratch,
      });
      const res = spawnSync(spec.command, spec.args, {
        encoding: "utf8",
        windowsHide: true,
        timeout: 8000 + (spec.timeoutHeadroomMs ?? 0),
        env: spec.env,
      });
      const timedOut = isSpawnTimeout(res);
      spec.onSpawnComplete?.(timedOut);
      return { res, timedOut };
    };

    let attempt = tryGitVersion(false);
    if (attempt.res.status !== 0 && !attempt.timedOut) {
      attempt = tryGitVersion(true);
    }
    if (attempt.res.status === 0 && attempt.res.stdout.includes("git version")) {
      cachedProbe = {
        available: true,
        driver: "win-job-appcontainer",
        gitExe,
        winHelper: win.helper,
      };
      return cachedProbe;
    }
    const reason = (
      attempt.res.error?.message ||
      attempt.res.stderr?.trim() ||
      `AppContainer git probe exited ${attempt.res.status}`
    ).slice(0, 300);
    const result: GitSandboxProbeResult = { available: false, driver: "none", reason };
    if (!attempt.timedOut) cachedProbe = result;
    return result;
  }

  cachedProbe = { available: false, driver: "none", reason: `Unsupported OS sandbox platform: ${process.platform}` };
  return cachedProbe;
}

/** Builds the OS-specific sandboxed spawn specification for a read-only git command in `root`. */
export function prepareGitSandboxSpawn(opts: {
  root: string;
  gitArgs: string[];
  configEntries: Array<[string, string]>;
  timeoutMs?: number;
  probe: GitSandboxProbeResult;
}): GitSandboxSpawnSpec | null {
  const { probe } = opts;
  if (!probe.available || probe.driver === "none" || !probe.gitExe) return null;
  const realRoot = realOrAbs(opts.root);
  const { roDirs } = resolveGitMountDirs(realRoot);

  if (probe.driver === "bwrap") {
    if (!probe.bwrap) return null;
    return buildLinuxGitSandboxSpec({
      bwrap: probe.bwrap,
      gitExe: probe.gitExe,
      realRoot,
      roDirs,
      gitArgs: opts.gitArgs,
      configEntries: opts.configEntries,
      gitRuntimeRoDirs: probe.gitRuntimeRoDirs,
    });
  }

  if (probe.driver === "seatbelt") {
    return buildMacosGitSandboxSpec({
      gitExe: probe.gitExe,
      realRoot,
      roDirs,
      gitArgs: opts.gitArgs,
      configEntries: opts.configEntries,
      gitRuntimeRoDirs: probe.gitRuntimeRoDirs,
    });
  }

  if (probe.driver === "win-job-appcontainer") {
    if (!probe.winHelper) return null;
    return buildWindowsGitSandboxSpec({
      helper: probe.winHelper,
      gitExe: probe.gitExe,
      realRoot,
      roDirs,
      gitArgs: opts.gitArgs,
      configEntries: opts.configEntries,
      timeoutMs: opts.timeoutMs,
    });
  }

  return null;
}
