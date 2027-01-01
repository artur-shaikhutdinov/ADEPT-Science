import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  prepareGitSandboxSpawn,
  probeGitSandbox,
  type GitSandboxDriver,
  type GitSandboxMode,
  type GitSandboxProbeResult,
} from "./git-sandbox.ts";

/**
 * Hardened `git` for project directories (SEC-04, #51).
 *
 * A project may come from someone else's archive, and git reads that repository's own `.git/config`
 * and `.gitattributes`. Several keys there name commands that git runs during read-only operations:
 * `core.fsmonitor` (status, diff), `filter.<driver>.clean|smudge|process` (status/diff re-hash a
 * modified file), `diff.<driver>.textconv|command` and `diff.external` (diff), and hooks such as
 * `post-index-change` (status may write the index). Without this helper, opening such a project and
 * looking at its status or diff runs those commands with the user's rights, outside the sandbox.
 *
 * Every call therefore:
 * - disables fsmonitor and hooks, and blanks every filter/diff driver defined in the repository's
 *   own config (local and worktree scope), passed as command-scope config via `GIT_CONFIG_COUNT`
 *   (which outranks the repository config and, unlike `-c`, allows `=` in driver names);
 * - adds `--no-ext-diff --no-textconv` to `diff` and `--ignore-submodules=all` to `status`/`diff`
 *   (a submodule has its own config, with driver names we have not blanked);
 * - runs with `--no-pager --no-optional-locks`, `GIT_OPTIONAL_LOCKS=0` and `GIT_TERMINAL_PROMPT=0`.
 *
 * If any of this cannot be guaranteed (git older than 2.31 ignores `GIT_CONFIG_COUNT` silently, or the
 * driver listing fails), the runner fails closed and does not run git at all.
 * Inherited variables such as `GIT_DIR` or `GIT_CONFIG_PARAMETERS` are removed from its environment.
 *
 * System and global config are left alone on purpose: they belong to the user or the administrator,
 * not to the project, and carry settings such as `core.autocrlf` that change what status reports.
 */

export type GitRunOptions = { timeout?: number; maxBuffer?: number };
export type GitRunner = ((args: string[], opts?: GitRunOptions) => SpawnSyncReturns<string>) & {
  /**
   * Why this runner refuses to run git, or `null` when the hardening is in place. When set, calls
   * never start a process (fail closed) and return a failed result carrying this reason.
   */
  readonly unavailable: string | null;
  /** OS sandbox driver enforcing read-only/no-network isolation, or `"none"` for unsandboxed host runs. */
  readonly sandboxDriver: GitSandboxDriver;
};
export type GitAsyncRunResult = {
  stdout: string;
  stderr: string;
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
};
export type AsyncGitRunner = ((args: string[], opts?: GitRunOptions) => Promise<GitAsyncRunResult>) & {
  /**
   * Why this runner refuses to run git, or `null` when the hardening is in place. When set, calls
   * never start a process (fail closed) and resolve to a failed result carrying this reason.
   */
  readonly unavailable: string | null;
  /** OS sandbox driver enforcing read-only/no-network isolation, or `"none"` for unsandboxed host runs. */
  readonly sandboxDriver: GitSandboxDriver;
};
export type GitRunnerOptions = {
  /** Internal scratch index owned by the host. Never used by sandboxed readers. */
  scratchIndex?: string;
  /** Output of `git --version` to use instead of probing (tests). */
  gitVersion?: string;
  /**
   * `"required"` runs read-only git calls inside the OS sandbox (read-only repo, no network) and
   * fails closed if the OS sandbox is unavailable. Defaults to `"off"` (SEC-04 host hardening).
   */
  sandbox?: GitSandboxMode;
  /** Optional OS sandbox probe override (tests). */
  sandboxProbe?: () => GitSandboxProbeResult;
};
export type GitDriverCacheStats = {
  hits: number;
  misses: number;
  size: number;
};

/** `GIT_CONFIG_COUNT` needs Git 2.31; `config --show-scope` needs 2.26. */
export const MIN_GIT_VERSION: readonly [number, number] = [2, 31];
export const GIT_UNAVAILABLE = {
  notFound: "git not found",
  versionUnknown: "git version unknown",
  tooOld: `git>=${MIN_GIT_VERSION.join(".")} required`,
  configListingFailed: "config listing failed",
  sandboxUnavailable: "git sandbox unavailable",
} as const;

const SANDBOXED_READONLY_SUBCOMMANDS = new Set(["status", "diff", "rev-parse", "ls-files"]);
const SANDBOXED_SUBCOMMAND_DENIED = "sandboxed git only permits read-only subcommands";

/** Config keys whose value is a command run during status/diff. */
const DRIVER_COMMAND_KEY = /^(filter\..+\.(clean|smudge|process)|diff\..+\.(textconv|command))$/i;
const FILTER_REQUIRED_KEY = /^filter\..+\.required$/i;
/** Config keys that pull in external files or branch/env-conditional config; never cached. */
const INCLUDE_KEY = /^(include\.path|includeif\..+\.path)$/i;

const DEFAULT_MAX_BUFFER = 1024 * 1024;
const MAX_CACHED_CONFIG_BYTES = 128 * 1024;
const MAX_GITFILE_BYTES = 4096;
const MAX_DRIVER_CACHE_ENTRIES = 64;
const DRIVER_CACHE_TTL_MS = 60_000;
const POST_KILL_SETTLE_MS = 250;

/**
 * Inherited variables that would redirect git to another repository, index or object store, or add
 * config of their own, overriding `-C <root>` and our command-scope config (e.g. when the host was
 * started from inside a git hook or an IDE terminal). Matched case-insensitively for Windows.
 */
const INHERITED_GIT_VARS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_EXTERNAL_DIFF",
  "GIT_CEILING_DIRECTORIES",
]);
const INHERITED_GIT_CONFIG_ENTRY = /^GIT_CONFIG_(KEY|VALUE)_\d+$/;

function hardeningConfig(): Array<[string, string]> {
  return [
    ["core.fsmonitor", "false"],
    ["core.hooksPath", os.devNull],
  ];
}

function baseEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (INHERITED_GIT_VARS.has(upper) || INHERITED_GIT_CONFIG_ENTRY.test(upper)) continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  return env;
}

function configEnv(entries: Array<[string, string]>): NodeJS.ProcessEnv {
  const env = baseEnv();
  env.GIT_CONFIG_COUNT = String(entries.length);
  entries.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

const BASE_FLAGS = ["--no-pager", "--no-optional-locks"];

/** `[major, minor, patch]` from `git --version` output, or `null` if it cannot be read. */
export function parseGitVersion(text: string): [number, number, number] | null {
  const m = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

/** The reason a git version cannot be used, or `null` if it is recent enough. */
export function gitVersionProblem(versionText: string | null): string | null {
  if (versionText === null) return GIT_UNAVAILABLE.notFound;
  const v = parseGitVersion(versionText);
  if (!v) return GIT_UNAVAILABLE.versionUnknown;
  const [major, minor] = MIN_GIT_VERSION;
  if (v[0] < major || (v[0] === major && v[1] < minor)) return GIT_UNAVAILABLE.tooOld;
  return null;
}

function spawnCommandAsync(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  opts: GitRunOptions = {},
  cwd?: string,
): Promise<GitAsyncRunResult> {
  const maxBuffer = opts.maxBuffer !== undefined && opts.maxBuffer > 0 ? opts.maxBuffer : DEFAULT_MAX_BUFFER;
  return new Promise<GitAsyncRunResult>(resolve => {
    const child = spawn(command, args, {
      windowsHide: true,
      env,
      ...(cwd ? { cwd } : {}),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let runError: Error | undefined;
    let timeoutHandle: NodeJS.Timeout | undefined;
    let killSettleHandle: NodeJS.Timeout | undefined;

    const finish = (status: number | null, signal: NodeJS.Signals | null, error?: Error) => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (killSettleHandle) clearTimeout(killSettleHandle);
      const finalError = runError ?? error;
      resolve({
        stdout: stdoutChunks.length ? Buffer.concat(stdoutChunks).toString("utf8") : "",
        stderr: stderrChunks.length ? Buffer.concat(stderrChunks).toString("utf8") : "",
        status,
        signal,
        ...(finalError ? { error: finalError } : {}),
      });
    };

    const abortChild = (err: Error) => {
      if (settled || runError) return;
      runError = err;
      child.stdout?.destroy();
      child.stderr?.destroy();
      try {
        child.kill();
      } catch {
        // Process already exited.
      }
      killSettleHandle = setTimeout(() => {
        finish(null, null, err);
      }, POST_KILL_SETTLE_MS);
      killSettleHandle.unref?.();
    };

    if (opts.timeout !== undefined && opts.timeout > 0) {
      timeoutHandle = setTimeout(() => {
        const err = Object.assign(new Error(`git timed out after ${opts.timeout}ms`), { code: "ETIMEDOUT" });
        abortChild(err);
      }, opts.timeout);
      timeoutHandle.unref?.();
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled || runError) return;
      const remaining = maxBuffer - stdoutBytes;
      if (chunk.length > remaining) {
        if (remaining > 0) {
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes += remaining;
        }
        const err = Object.assign(new Error("stdout maxBuffer length exceeded"), { code: "ENOBUFS" });
        abortChild(err);
        return;
      }
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled || runError) return;
      const remaining = maxBuffer - stderrBytes;
      if (chunk.length > remaining) {
        if (remaining > 0) {
          stderrChunks.push(chunk.subarray(0, remaining));
          stderrBytes += remaining;
        }
        const err = Object.assign(new Error("stderr maxBuffer length exceeded"), { code: "ENOBUFS" });
        abortChild(err);
        return;
      }
      stderrChunks.push(chunk);
      stderrBytes += chunk.length;
    });

    child.on("error", err => {
      finish(null, null, err);
    });

    child.on("close", (code, signal) => {
      finish(code, signal);
    });
  });
}

// Probed once per process. A failed probe is not cached, so installing git later is picked up.
let cachedGitVersion: string | null = null;
let versionProbeInFlight: Promise<string | null> | null = null;

function probeGitVersion(): string | null {
  if (cachedGitVersion !== null) return cachedGitVersion;
  const res = spawnSync("git", ["--version"], { encoding: "utf8", timeout: 5000, windowsHide: true, env: baseEnv() });
  if (res.status !== 0 || res.error || !res.stdout) return null;
  cachedGitVersion = res.stdout.trim();
  return cachedGitVersion;
}

function probeGitVersionAsync(): Promise<string | null> {
  if (cachedGitVersion !== null) return Promise.resolve(cachedGitVersion);
  if (versionProbeInFlight) return versionProbeInFlight;
  versionProbeInFlight = spawnCommandAsync("git", ["--version"], baseEnv(), { timeout: 5000 })
    .then(res => {
      if (res.status !== 0 || res.error || !res.stdout) return null;
      cachedGitVersion = res.stdout.trim();
      return cachedGitVersion;
    })
    .finally(() => {
      versionProbeInFlight = null;
    });
  return versionProbeInFlight;
}

type WatchedEntry =
  { path: string; kind: "absent" } | { path: string; kind: "dir" } | { path: string; kind: "file"; bytes: Buffer };

type RepoConfigWatch = {
  repoRoot: string | null;
  entries: WatchedEntry[];
  watchedConfigPaths: Set<string>;
};

type DriverCacheEntry = {
  overrides: Array<[string, string]>;
  watch: RepoConfigWatch;
  cachedAt: number;
};

const driverOverrideCache = new Map<string, DriverCacheEntry>();
let driverCacheHits = 0;
let driverCacheMisses = 0;

/** Clears the per-root driver-override cache (primarily for deterministic testing). */
export function resetGitDriverCache(): void {
  driverOverrideCache.clear();
  driverCacheHits = 0;
  driverCacheMisses = 0;
}

/** Diagnostics for the per-root driver-override cache. */
export function getGitDriverCacheStats(): GitDriverCacheStats {
  return { hits: driverCacheHits, misses: driverCacheMisses, size: driverOverrideCache.size };
}

function normalizeCanonicalPath(filePath: string): string | null {
  try {
    const resolved = fs.realpathSync.native(filePath);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  } catch {
    return null;
  }
}

function safeLstat(target: string): { stat: fs.Stats | null; absent: boolean } {
  try {
    return { stat: fs.lstatSync(target), absent: false };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { stat: null, absent: code === "ENOENT" };
  }
}

function readSmallNonSymlinkFile(filePath: string, maxBytes: number): Buffer | null {
  const { stat } = safeLstat(filePath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return null;
  try {
    const bytes = fs.readFileSync(filePath);
    return bytes.length <= maxBytes ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * Captures an exact filesystem watch snapshot of all paths that determine a root's local/worktree
 * git configuration (`.git` discovery chain, `config`, and `config.worktree`). Comparing exact
 * file bytes defeats coarse filesystem mtime granularity and same-size in-place overwrites.
 * Returns `null` if any path is unusual (symlinks, bare-repo `HEAD`, oversized config, etc.).
 */
function buildWatchSnapshot(canonicalRoot: string): RepoConfigWatch | null {
  const entries: WatchedEntry[] = [];
  const watchedConfigPaths = new Set<string>();
  const visitedDirs: string[] = [];

  let cur = canonicalRoot;
  let repoRoot: string | null = null;
  let dotGitStat: fs.Stats | null = null;

  for (;;) {
    visitedDirs.push(cur);
    const dotGit = path.join(cur, ".git");
    const probe = safeLstat(dotGit);
    if (probe.absent) {
      entries.push({ path: dotGit, kind: "absent" });
    } else if (probe.stat) {
      if (probe.stat.isSymbolicLink()) return null;
      repoRoot = cur;
      dotGitStat = probe.stat;
      break;
    } else {
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (!repoRoot || !dotGitStat) {
    // Non-repo directory: also verify no ancestor contains a bare-repo `HEAD`.
    for (const dir of visitedDirs) {
      const headPath = path.join(dir, "HEAD");
      const headProbe = safeLstat(headPath);
      if (!headProbe.absent) return null;
      entries.push({ path: headPath, kind: "absent" });
    }
    return { repoRoot: null, entries, watchedConfigPaths };
  }

  const dotGitPath = path.join(repoRoot, ".git");
  let gitDir: string;
  let commonDir: string;

  if (dotGitStat.isDirectory()) {
    entries.push({ path: dotGitPath, kind: "dir" });
    gitDir = dotGitPath;
    commonDir = dotGitPath;
  } else if (dotGitStat.isFile()) {
    const gitfileBytes = readSmallNonSymlinkFile(dotGitPath, MAX_GITFILE_BYTES);
    if (!gitfileBytes) return null;
    entries.push({ path: dotGitPath, kind: "file", bytes: gitfileBytes });
    const firstLine = gitfileBytes.toString("utf8").split(/\r?\n/, 1)[0] ?? "";
    const match = /^gitdir:\s*(.+?)\s*$/.exec(firstLine);
    if (!match) return null;
    gitDir = path.resolve(repoRoot, match[1]);
    const gitDirProbe = safeLstat(gitDir);
    if (!gitDirProbe.stat || gitDirProbe.stat.isSymbolicLink() || !gitDirProbe.stat.isDirectory()) return null;
    entries.push({ path: gitDir, kind: "dir" });

    const commonDirFile = path.join(gitDir, "commondir");
    const commonProbe = safeLstat(commonDirFile);
    if (commonProbe.absent) {
      entries.push({ path: commonDirFile, kind: "absent" });
      commonDir = gitDir;
    } else if (commonProbe.stat && !commonProbe.stat.isSymbolicLink() && commonProbe.stat.isFile()) {
      const commonBytes = readSmallNonSymlinkFile(commonDirFile, MAX_GITFILE_BYTES);
      if (!commonBytes) return null;
      entries.push({ path: commonDirFile, kind: "file", bytes: commonBytes });
      const rawCommon = commonBytes.toString("utf8").trim();
      if (!rawCommon) return null;
      commonDir = path.resolve(gitDir, rawCommon);
      const resolvedCommonProbe = safeLstat(commonDir);
      if (
        !resolvedCommonProbe.stat ||
        resolvedCommonProbe.stat.isSymbolicLink() ||
        !resolvedCommonProbe.stat.isDirectory()
      ) {
        return null;
      }
      entries.push({ path: commonDir, kind: "dir" });
    } else {
      return null;
    }
  } else {
    return null;
  }

  const configPath = path.join(commonDir, "config");
  const configBytes = readSmallNonSymlinkFile(configPath, MAX_CACHED_CONFIG_BYTES);
  const configCanonical = configBytes ? normalizeCanonicalPath(configPath) : null;
  if (!configBytes || !configCanonical) return null;
  entries.push({ path: configPath, kind: "file", bytes: configBytes });
  watchedConfigPaths.add(configCanonical);

  const worktreeConfigPath = path.join(gitDir, "config.worktree");
  const wtProbe = safeLstat(worktreeConfigPath);
  if (wtProbe.absent) {
    entries.push({ path: worktreeConfigPath, kind: "absent" });
  } else if (wtProbe.stat && !wtProbe.stat.isSymbolicLink() && wtProbe.stat.isFile()) {
    const wtBytes = readSmallNonSymlinkFile(worktreeConfigPath, MAX_CACHED_CONFIG_BYTES);
    const wtCanonical = wtBytes ? normalizeCanonicalPath(worktreeConfigPath) : null;
    if (!wtBytes || !wtCanonical) return null;
    entries.push({ path: worktreeConfigPath, kind: "file", bytes: wtBytes });
    watchedConfigPaths.add(wtCanonical);
  } else {
    return null;
  }

  return { repoRoot, entries, watchedConfigPaths };
}

function isWatchValid(watch: RepoConfigWatch): boolean {
  for (const entry of watch.entries) {
    const probe = safeLstat(entry.path);
    if (entry.kind === "absent") {
      if (!probe.absent) return false;
      continue;
    }
    if (!probe.stat || probe.stat.isSymbolicLink()) return false;
    if (entry.kind === "dir") {
      if (!probe.stat.isDirectory()) return false;
      continue;
    }
    if (!probe.stat.isFile() || probe.stat.size !== entry.bytes.length) return false;
    try {
      if (!fs.readFileSync(entry.path).equals(entry.bytes)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function lookupDriverCache(canonicalRoot: string): Array<[string, string]> | null {
  const entry = driverOverrideCache.get(canonicalRoot);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > DRIVER_CACHE_TTL_MS || !isWatchValid(entry.watch)) {
    driverOverrideCache.delete(canonicalRoot);
    return null;
  }
  // Refresh LRU order.
  driverOverrideCache.delete(canonicalRoot);
  driverOverrideCache.set(canonicalRoot, entry);
  driverCacheHits += 1;
  return entry.overrides;
}

function storeDriverCache(canonicalRoot: string, overrides: Array<[string, string]>, watch: RepoConfigWatch): void {
  if (!isWatchValid(watch)) return;
  if (driverOverrideCache.has(canonicalRoot)) {
    driverOverrideCache.delete(canonicalRoot);
  } else if (driverOverrideCache.size >= MAX_DRIVER_CACHE_ENTRIES) {
    const oldestKey = driverOverrideCache.keys().next().value;
    if (oldestKey !== undefined) driverOverrideCache.delete(oldestKey);
  }
  driverOverrideCache.set(canonicalRoot, { overrides, watch, cachedAt: Date.now() });
}

function parseDriverOverrides(
  stdout: string,
  watchBefore: RepoConfigWatch | null,
): { overrides: Array<[string, string]>; cacheable: boolean } {
  const overrides: Array<[string, string]> = [];
  const seen = new Set<string>();
  let cacheable = watchBefore !== null;
  let observedLocalEntries = 0;

  // --null --show-scope --show-origin: "<scope>\0<origin>\0<key>\n<value>\0" for every entry.
  const parts = stdout.split("\0");
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const scope = parts[i];
    if (scope !== "local" && scope !== "worktree") continue;
    observedLocalEntries += 1;
    const origin = parts[i + 1];
    const entry = parts[i + 2];
    const nl = entry.indexOf("\n");
    const key = nl >= 0 ? entry.slice(0, nl) : entry;

    if (cacheable) {
      if (INCLUDE_KEY.test(key) || !origin.startsWith("file:") || !watchBefore?.repoRoot) {
        cacheable = false;
      } else {
        const rawOriginPath = origin.slice("file:".length);
        const resolvedOrigin = path.isAbsolute(rawOriginPath)
          ? rawOriginPath
          : path.resolve(watchBefore.repoRoot, rawOriginPath);
        const canonicalOrigin = normalizeCanonicalPath(resolvedOrigin);
        if (!canonicalOrigin || !watchBefore.watchedConfigPaths.has(canonicalOrigin)) {
          cacheable = false;
        }
      }
    }

    if (seen.has(key)) continue;
    if (DRIVER_COMMAND_KEY.test(key)) {
      seen.add(key);
      overrides.push([key, ""]);
    } else if (FILTER_REQUIRED_KEY.test(key)) {
      // A required filter with no command would make status fail instead of falling back.
      seen.add(key);
      overrides.push([key, "false"]);
    }
  }

  if (cacheable && watchBefore) {
    const expectedRepo = watchBefore.repoRoot !== null;
    if (observedLocalEntries > 0 !== expectedRepo) {
      cacheable = false;
    }
  }

  return { overrides, cacheable };
}

function configListArgs(root: string): string[] {
  return [...BASE_FLAGS, "-C", root, "config", "--null", "--list", "--show-scope", "--show-origin", "--includes"];
}

function isTimedOutResult(res: { status: number | null; error?: Error }): boolean {
  return (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || res.status === 124;
}

function sandboxUnavailableReason(probe: GitSandboxProbeResult): string {
  return probe.reason ? `${GIT_UNAVAILABLE.sandboxUnavailable}: ${probe.reason}` : GIT_UNAVAILABLE.sandboxUnavailable;
}

function syncRefusalResult(reason: string): SpawnSyncReturns<string> {
  return {
    pid: 0,
    output: [null, "", reason],
    stdout: "",
    stderr: reason,
    status: null,
    signal: null,
    error: new Error(reason),
  };
}

function asyncRefusalResult(reason: string): GitAsyncRunResult {
  return {
    stdout: "",
    stderr: reason,
    status: null,
    signal: null,
    error: new Error(reason),
  };
}

/**
 * Filter and diff drivers defined by the repository itself, blanked out, or `null` if the listing
 * failed. Listing config runs no command, and it already runs with fsmonitor and hooks disabled.
 * Even outside a repository `git config --list` exits 0 with global/system entries, and inside one
 * the local config is never empty, so a failure or empty output here is abnormal.
 */
function repositoryDriverOverrides(
  root: string,
  base: Array<[string, string]>,
  sandboxProbe?: GitSandboxProbeResult,
): Array<[string, string]> | null {
  const canonicalRoot = normalizeCanonicalPath(path.resolve(root));
  if (canonicalRoot) {
    const cached = lookupDriverCache(canonicalRoot);
    if (cached !== null) return cached;
  }
  driverCacheMisses += 1;
  const watchBefore = canonicalRoot ? buildWatchSnapshot(canonicalRoot) : null;
  if (sandboxProbe && canonicalRoot && watchBefore && watchBefore.repoRoot === null) {
    // Verified non-repo (no .git or HEAD in any ancestor): avoid ascending into restricted parent dirs inside sandbox.
    const empty: Array<[string, string]> = [];
    storeDriverCache(canonicalRoot, empty, watchBefore);
    return empty;
  }
  let res: SpawnSyncReturns<string>;
  if (sandboxProbe) {
    const realRoot = canonicalRoot ? fs.realpathSync(path.resolve(root)) : path.resolve(root);
    const spec = prepareGitSandboxSpawn({
      root: realRoot,
      gitArgs: configListArgs(realRoot),
      configEntries: base,
      timeoutMs: 5000,
      probe: sandboxProbe,
    });
    if (!spec) return null;
    res = spawnSync(spec.command, spec.args, {
      encoding: "utf8",
      cwd: spec.cwd,
      timeout: 5000 + (spec.timeoutHeadroomMs ?? 0),
      windowsHide: true,
      env: spec.env,
    });
    spec.onSpawnComplete?.(isTimedOutResult(res));
  } else {
    res = spawnSync("git", configListArgs(root), {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      env: configEnv(base),
    });
  }
  if (res.status !== 0 || res.error || !res.stdout) return null;
  const { overrides, cacheable } = parseDriverOverrides(res.stdout, watchBefore);
  if (canonicalRoot && cacheable && watchBefore) {
    storeDriverCache(canonicalRoot, overrides, watchBefore);
  }
  return overrides;
}

async function repositoryDriverOverridesAsync(
  root: string,
  base: Array<[string, string]>,
  sandboxProbe?: GitSandboxProbeResult,
): Promise<Array<[string, string]> | null> {
  const canonicalRoot = normalizeCanonicalPath(path.resolve(root));
  if (canonicalRoot) {
    const cached = lookupDriverCache(canonicalRoot);
    if (cached !== null) return cached;
  }
  driverCacheMisses += 1;
  const watchBefore = canonicalRoot ? buildWatchSnapshot(canonicalRoot) : null;
  if (sandboxProbe && canonicalRoot && watchBefore && watchBefore.repoRoot === null) {
    const empty: Array<[string, string]> = [];
    storeDriverCache(canonicalRoot, empty, watchBefore);
    return empty;
  }
  let res: GitAsyncRunResult;
  if (sandboxProbe) {
    const realRoot = canonicalRoot ? fs.realpathSync(path.resolve(root)) : path.resolve(root);
    const spec = prepareGitSandboxSpawn({
      root: realRoot,
      gitArgs: configListArgs(realRoot),
      configEntries: base,
      timeoutMs: 5000,
      probe: sandboxProbe,
    });
    if (!spec) return null;
    res = await spawnCommandAsync(
      spec.command,
      spec.args,
      spec.env,
      { timeout: 5000 + (spec.timeoutHeadroomMs ?? 0) },
      spec.cwd,
    );
    spec.onSpawnComplete?.(isTimedOutResult(res));
  } else {
    res = await spawnCommandAsync("git", configListArgs(root), configEnv(base), { timeout: 5000 });
  }
  if (res.status !== 0 || res.error || !res.stdout) return null;
  const { overrides, cacheable } = parseDriverOverrides(res.stdout, watchBefore);
  if (canonicalRoot && cacheable && watchBefore) {
    storeDriverCache(canonicalRoot, overrides, watchBefore);
  }
  return overrides;
}

function hardenArgs(args: string[]): string[] {
  const [sub, ...rest] = args;
  if (sub === "diff") return [sub, "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", ...rest];
  if (sub === "status") return [sub, "--ignore-submodules=all", ...rest];
  return args;
}

/** A runner that never starts git and reports why. */
function refusingRunner(reason: string): GitRunner {
  const run = (() => syncRefusalResult(reason)) as unknown as GitRunner;
  return Object.assign(run, { unavailable: reason, sandboxDriver: "none" as const });
}

/** An async runner that never starts git and reports why. */
function refusingAsyncRunner(reason: string): AsyncGitRunner {
  const run = (): Promise<GitAsyncRunResult> => Promise.resolve(asyncRefusalResult(reason));
  return Object.assign(run, { unavailable: reason, sandboxDriver: "none" as const });
}

/**
 * Prepare hardened git calls for one project root. Reuse the runner for several calls on the same
 * root (it lists the repository's drivers once). If the hardening cannot be guaranteed (git missing
 * or older than 2.31, driver listing failed, or `sandbox: "required"` with an unavailable OS
 * sandbox), the runner fails closed: it never runs git and `runner.unavailable` says why.
 */
export function createGitRunner(root: string, options: GitRunnerOptions = {}): GitRunner {
  const versionProblem = gitVersionProblem(options.gitVersion ?? probeGitVersion());
  if (versionProblem) return refusingRunner(versionProblem);

  const requireSandbox = options.sandbox === "required";
  let sbProbe: GitSandboxProbeResult | undefined;
  if (requireSandbox) {
    sbProbe = (options.sandboxProbe ?? probeGitSandbox)();
    if (!sbProbe.available || sbProbe.driver === "none") {
      return refusingRunner(sandboxUnavailableReason(sbProbe));
    }
  }

  const base = hardeningConfig();
  const drivers = repositoryDriverOverrides(root, base, sbProbe);
  if (drivers === null) return refusingRunner(GIT_UNAVAILABLE.configListingFailed);
  const allConfig = [...base, ...drivers];

  if (sbProbe) {
    const activeProbe = sbProbe;
    const run = (args: string[], opts: GitRunOptions = {}) => {
      if (!args.length || !SANDBOXED_READONLY_SUBCOMMANDS.has(args[0])) {
        return syncRefusalResult(SANDBOXED_SUBCOMMAND_DENIED);
      }
      const realRoot = (() => {
        try {
          return fs.realpathSync(path.resolve(root));
        } catch {
          return path.resolve(root);
        }
      })();
      const spec = prepareGitSandboxSpawn({
        root: realRoot,
        gitArgs: [...BASE_FLAGS, "-C", realRoot, ...hardenArgs(args)],
        configEntries: allConfig,
        timeoutMs: opts.timeout,
        probe: activeProbe,
      });
      if (!spec) return syncRefusalResult(GIT_UNAVAILABLE.sandboxUnavailable);
      const outerTimeout =
        opts.timeout !== undefined ? opts.timeout + (spec.timeoutHeadroomMs ?? 0) : spec.timeoutHeadroomMs;
      const res = spawnSync(spec.command, spec.args, {
        encoding: "utf8",
        cwd: spec.cwd,
        windowsHide: true,
        env: spec.env,
        ...(outerTimeout !== undefined ? { timeout: outerTimeout } : {}),
        ...(opts.maxBuffer !== undefined ? { maxBuffer: opts.maxBuffer } : {}),
      });
      spec.onSpawnComplete?.(isTimedOutResult(res));
      return res;
    };
    return Object.assign(run, { unavailable: null, sandboxDriver: activeProbe.driver });
  }

  const env = configEnv(allConfig);
  const run = (args: string[], opts: GitRunOptions = {}) =>
    spawnSync("git", [...BASE_FLAGS, "-C", root, ...hardenArgs(args)], {
      encoding: "utf8",
      windowsHide: true,
      env,
      ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
      ...(opts.maxBuffer !== undefined ? { maxBuffer: opts.maxBuffer } : {}),
    });
  return Object.assign(run, { unavailable: null, sandboxDriver: "none" as const });
}

/**
 * Prepare non-blocking hardened git calls for one project root, sharing the same fail-closed
 * version probe, OS sandbox support, and content-verified driver-override cache as `createGitRunner`.
 */
export async function createAsyncGitRunner(root: string, options: GitRunnerOptions = {}): Promise<AsyncGitRunner> {
  const versionText = options.gitVersion !== undefined ? options.gitVersion : await probeGitVersionAsync();
  const versionProblem = gitVersionProblem(versionText);
  if (versionProblem) return refusingAsyncRunner(versionProblem);

  const requireSandbox = options.sandbox === "required";
  let sbProbe: GitSandboxProbeResult | undefined;
  if (requireSandbox) {
    sbProbe = (options.sandboxProbe ?? probeGitSandbox)();
    if (!sbProbe.available || sbProbe.driver === "none") {
      return refusingAsyncRunner(sandboxUnavailableReason(sbProbe));
    }
  }

  const base = hardeningConfig();
  const drivers = await repositoryDriverOverridesAsync(root, base, sbProbe);
  if (drivers === null) return refusingAsyncRunner(GIT_UNAVAILABLE.configListingFailed);
  const allConfig = [...base, ...drivers];

  if (sbProbe) {
    const activeProbe = sbProbe;
    const run = async (args: string[], opts: GitRunOptions = {}): Promise<GitAsyncRunResult> => {
      if (!args.length || !SANDBOXED_READONLY_SUBCOMMANDS.has(args[0])) {
        return asyncRefusalResult(SANDBOXED_SUBCOMMAND_DENIED);
      }
      const realRoot = (() => {
        try {
          return fs.realpathSync(path.resolve(root));
        } catch {
          return path.resolve(root);
        }
      })();
      const spec = prepareGitSandboxSpawn({
        root: realRoot,
        gitArgs: [...BASE_FLAGS, "-C", realRoot, ...hardenArgs(args)],
        configEntries: allConfig,
        timeoutMs: opts.timeout,
        probe: activeProbe,
      });
      if (!spec) return asyncRefusalResult(GIT_UNAVAILABLE.sandboxUnavailable);
      const outerTimeout =
        opts.timeout !== undefined ? opts.timeout + (spec.timeoutHeadroomMs ?? 0) : spec.timeoutHeadroomMs;
      const res = await spawnCommandAsync(
        spec.command,
        spec.args,
        spec.env,
        {
          ...(outerTimeout !== undefined ? { timeout: outerTimeout } : {}),
          ...(opts.maxBuffer !== undefined ? { maxBuffer: opts.maxBuffer } : {}),
        },
        spec.cwd,
      );
      spec.onSpawnComplete?.(isTimedOutResult(res));
      return res;
    };
    return Object.assign(run, { unavailable: null, sandboxDriver: activeProbe.driver });
  }

  const env = configEnv(allConfig);
  if (options.scratchIndex) env.GIT_INDEX_FILE = options.scratchIndex;
  const run = (args: string[], opts: GitRunOptions = {}) =>
    spawnCommandAsync("git", [...BASE_FLAGS, "-C", root, ...hardenArgs(args)], env, opts);
  return Object.assign(run, { unavailable: null, sandboxDriver: "none" as const });
}

/** One hardened git call in `root`. */
export function runGit(root: string, args: string[], opts?: GitRunOptions): SpawnSyncReturns<string> {
  return createGitRunner(root)(args, opts);
}

/** One non-blocking hardened git call in `root`. */
export async function runGitAsync(root: string, args: string[], opts?: GitRunOptions): Promise<GitAsyncRunResult> {
  return (await createAsyncGitRunner(root))(args, opts);
}
