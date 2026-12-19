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
 * System and global config are left alone on purpose: they belong to the user or the administrator,
 * not to the project, and carry settings such as `core.autocrlf` that change what status reports.
 */

export type GitRunOptions = { timeout?: number; maxBuffer?: number };
export type GitRunner = (args: string[], opts?: GitRunOptions) => SpawnSyncReturns<string>;

/** Config keys whose value is a command run during status/diff. */
const DRIVER_COMMAND_KEY = /^(filter\..+\.(clean|smudge|process)|diff\..+\.(textconv|command))$/i;
const FILTER_REQUIRED_KEY = /^filter\..+\.required$/i;

function hardeningConfig(): Array<[string, string]> {
  return [
    ["core.fsmonitor", "false"],
    ["core.hooksPath", os.devNull],
  ];
}

function configEnv(entries: Array<[string, string]>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_COUNT: String(entries.length),
  };
  entries.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

const BASE_FLAGS = ["--no-pager", "--no-optional-locks"];

/**
 * Filter and diff drivers defined by the repository itself, blanked out. Listing config runs no
 * command, and it already runs with fsmonitor and hooks disabled.
 */
function repositoryDriverOverrides(root: string, base: Array<[string, string]>): Array<[string, string]> {
  const res = spawnSync("git", [...BASE_FLAGS, "-C", root, "config", "--null", "--list", "--show-scope", "--includes"], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
    env: configEnv(base),
  });
  if (res.status !== 0 || res.error || !res.stdout) return [];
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

/**
 * Prepare hardened git calls for one project root. Reuse the runner for several calls on the same
 * root (it lists the repository's drivers once).
 */
export function createGitRunner(root: string): GitRunner {
  const base = hardeningConfig();
  const env = configEnv([...base, ...repositoryDriverOverrides(root, base)]);
  return (args, opts = {}) =>
    spawnSync("git", [...BASE_FLAGS, "-C", root, ...hardenArgs(args)], {
      encoding: "utf8",
      windowsHide: true,
      env,
      ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
      ...(opts.maxBuffer !== undefined ? { maxBuffer: opts.maxBuffer } : {}),
    });
}

/** One hardened git call in `root`. */
export function runGit(root: string, args: string[], opts?: GitRunOptions): SpawnSyncReturns<string> {
  return createGitRunner(root)(args, opts);
}
