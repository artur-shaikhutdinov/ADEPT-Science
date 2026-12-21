import os from "node:os";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";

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
};
export type GitRunnerOptions = {
  /** Output of `git --version` to use instead of probing (tests). */
  gitVersion?: string;
};

/** `GIT_CONFIG_COUNT` needs Git 2.31; `config --show-scope` needs 2.26. */
export const MIN_GIT_VERSION: readonly [number, number] = [2, 31];
export const GIT_UNAVAILABLE = {
  notFound: "git not found",
  versionUnknown: "git version unknown",
  tooOld: `git>=${MIN_GIT_VERSION.join(".")} required`,
  configListingFailed: "config listing failed",
} as const;

/** Config keys whose value is a command run during status/diff. */
const DRIVER_COMMAND_KEY = /^(filter\..+\.(clean|smudge|process)|diff\..+\.(textconv|command))$/i;
const FILTER_REQUIRED_KEY = /^filter\..+\.required$/i;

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

// Probed once per process. A failed probe is not cached, so installing git later is picked up.
let cachedGitVersion: string | null = null;
function probeGitVersion(): string | null {
  if (cachedGitVersion !== null) return cachedGitVersion;
  const res = spawnSync("git", ["--version"], { encoding: "utf8", timeout: 5000, windowsHide: true, env: baseEnv() });
  if (res.status !== 0 || res.error || !res.stdout) return null;
  cachedGitVersion = res.stdout.trim();
  return cachedGitVersion;
}

/**
 * Filter and diff drivers defined by the repository itself, blanked out, or `null` if the listing
 * failed. Listing config runs no command, and it already runs with fsmonitor and hooks disabled.
 * Even outside a repository `git config --list` exits 0 with global/system entries, and inside one
 * the local config is never empty, so a failure or empty output here is abnormal.
 */
function repositoryDriverOverrides(root: string, base: Array<[string, string]>): Array<[string, string]> | null {
  const res = spawnSync(
    "git",
    [...BASE_FLAGS, "-C", root, "config", "--null", "--list", "--show-scope", "--includes"],
    {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      env: configEnv(base),
    },
  );
  if (res.status !== 0 || res.error || !res.stdout) return null;
  const overrides: Array<[string, string]> = [];
  const seen = new Set<string>();
  // --null --show-scope: "<scope>\0<key>\n<value>\0" for every entry.
  const parts = res.stdout.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i];
    if (scope !== "local" && scope !== "worktree") continue;
    const nl = parts[i + 1].indexOf("\n");
    const key = nl >= 0 ? parts[i + 1].slice(0, nl) : parts[i + 1];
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
  const run = (() => ({
    pid: 0,
    output: [null, "", reason],
    stdout: "",
    stderr: reason,
    status: null,
    signal: null,
    error: new Error(reason),
  })) as unknown as GitRunner;
  return Object.assign(run, { unavailable: reason });
}

/**
 * Prepare hardened git calls for one project root. Reuse the runner for several calls on the same
 * root (it lists the repository's drivers once). If the hardening cannot be guaranteed (git missing
 * or older than 2.31, or the driver listing failed), the runner fails closed: it never runs git and
 * `runner.unavailable` says why.
 */
export function createGitRunner(root: string, options: GitRunnerOptions = {}): GitRunner {
  const versionProblem = gitVersionProblem(options.gitVersion ?? probeGitVersion());
  if (versionProblem) return refusingRunner(versionProblem);
  const base = hardeningConfig();
  const drivers = repositoryDriverOverrides(root, base);
  if (drivers === null) return refusingRunner(GIT_UNAVAILABLE.configListingFailed);
  const env = configEnv([...base, ...drivers]);
  const run = (args: string[], opts: GitRunOptions = {}) =>
    spawnSync("git", [...BASE_FLAGS, "-C", root, ...hardenArgs(args)], {
      encoding: "utf8",
      windowsHide: true,
      env,
      ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
      ...(opts.maxBuffer !== undefined ? { maxBuffer: opts.maxBuffer } : {}),
    });
  return Object.assign(run, { unavailable: null });
}

/** One hardened git call in `root`. */
export function runGit(root: string, args: string[], opts?: GitRunOptions): SpawnSyncReturns<string> {
  return createGitRunner(root)(args, opts);
}
