import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ServiceError } from "../../contracts/src/index.ts";

// The working folder of a blind reviewer: new, empty and outside the project, so that an agent that looks around finds
// neither the author's chat nor other reviews. It is no sandbox: the agent can still read every path that the user can.

//
// An agent that is only asked for its version or its models gets such a folder, too. It would otherwise start where the
// host was started, and could read the settings of a project there.

export type AgentFolder = {
  dir: string;
  /** Deletes the folder, after its agent has ended. Never fails: a folder that stays is only reported. */
  remove(): Promise<void>;
  /** The same for a caller that cannot wait. Usually the folder is gone at once; if something holds it, a moment later. */
  removeSoon(): void;
};

/** The path without links and, on Windows and macOS, in the spelling of the disk; as it came if there is nothing. */
function realPath(place: string): string {
  try {
    return fs.realpathSync.native(place);
  } catch {
    return path.resolve(place);
  }
}

function isWithin(root: string, place: string): boolean {
  const relative = path.relative(root, place);
  return relative === "" || (relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative));
}

const REVIEW_PREFIX = "adept-blind-review-";
const PROBE_PREFIX = "adept-agent-probe-";

/** Whether the folder `dir` is there. Throws if it is not the one that `made` describes. */
function isThere(dir: string, made: fs.BigIntStats): boolean {
  const now = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!now) return false;
  if (!now.isDirectory() || now.dev !== made.dev || now.ino !== made.ino) {
    throw new Error("something else has taken its place");
  }
  return true;
}

/** Deletes the folder `dir` if it is still the one that `made` describes. */
async function removeFolder(dir: string, made: fs.BigIntStats): Promise<void> {
  try {
    if (!isThere(dir, made)) return;
    // Links in the folder are deleted, not followed. Windows can hold a folder for a moment after its process has ended.
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch (err) {
    console.error(`The temporary folder of an agent was not deleted (${dir}): ${(err as Error).message}`);
  }
}

function newFolder(parent: string, prefix: string): AgentFolder {
  // On Linux and macOS only the user can open it. On Windows it gets the rights of the user's temporary folder.
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  const made = fs.lstatSync(dir, { bigint: true });
  return {
    dir,
    remove: () => removeFolder(dir, made),
    removeSoon: () => {
      try {
        if (isThere(dir, made)) fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        void removeFolder(dir, made);
      }
    },
  };
}

/** The folder for an agent that is only asked for its version or its models. */
export const createProbeFolder = (): AgentFolder => newFolder(realPath(os.tmpdir()), PROBE_PREFIX);

export function createReviewFolder(projectRoot: string): AgentFolder {
  const parent = realPath(os.tmpdir());
  if (isWithin(realPath(projectRoot), parent)) {
    throw new ServiceError(
      "HARNESS_UNAVAILABLE",
      `A blind reviewer must work outside the project, but the temporary folder ${parent} is in the project`,
    );
  }
  return newFolder(parent, REVIEW_PREFIX);
}

/** A review takes minutes, so nobody uses a folder that is this old. */
const LEFT_BEHIND_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes the folders that the agents of a crashed host have left in the temporary folder. Other hosts and tests use the same
 * one, so only a folder that has not changed for a day goes. Never fails. `now` is only for tests.
 */
export async function sweepAgentFolders(now = Date.now()): Promise<void> {
  try {
    const parent = realPath(os.tmpdir());
    for (const name of await fs.promises.readdir(parent)) {
      // As mkdtemp names them.
      const prefix = [REVIEW_PREFIX, PROBE_PREFIX].find(start => name.startsWith(start));
      if (!prefix || !/^[a-z0-9]{6}$/i.test(name.slice(prefix.length))) continue;
      const dir = path.join(parent, name);
      const found = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
      // For a link or a junction this is false. Windows does not tell whose it is: there each user has a temporary folder.
      if (!found?.isDirectory()) continue;
      if (process.getuid && found.uid !== BigInt(process.getuid())) continue;
      // The latest of the three: an agent that unpacks an archive can set the first one back.
      const changed = [found.mtimeMs, found.ctimeMs, found.birthtimeMs].reduce((a, b) => (a > b ? a : b));
      if (now - Number(changed) > LEFT_BEHIND_MS) await removeFolder(dir, found);
    }
  } catch (err) {
    console.error("Old temporary folders of agents were not deleted: " + (err as Error).message);
  }
}

/** The environment for a blind reviewer: without the variables, and without the entries of PATH, that name the project. */
export function withoutProjectPath(env: NodeJS.ProcessEnv, projectRoot: string, homeDir: string): NodeJS.ProcessEnv {
  const roots = [path.resolve(projectRoot), realPath(projectRoot)];
  // Every agent needs its home folder, so a project that contains it cannot be hidden.
  if (roots.some(root => isWithin(root, homeDir))) return env;
  const comparable = (text: string) => {
    if (process.platform === "win32") return text.replaceAll("/", "\\").toLowerCase();
    return process.platform === "darwin" ? text.toLowerCase() : text;
  };
  // Also as in a file URL, with %20 for a space.
  const names = roots
    .flatMap(root => [root, pathToFileURL(root).pathname.replace(/^\/(?=[a-z]:)/i, "")])
    .map(comparable);
  const namesProject = (value: string) =>
    names.some(name =>
      comparable(value)
        .split(name)
        .slice(1)
        .some(rest => /^($|[\\/:;"'\s])/.test(rest)),
    );
  const kept: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (/^path$/i.test(key)) {
      kept[key] = value
        .split(path.delimiter)
        .filter(entry => !namesProject(entry))
        .join(path.delimiter);
    } else if (!namesProject(value)) kept[key] = value;
  }
  return kept;
}

/** Takes the place of the project's path in what a blind reviewer reads. */
const PROJECT_PLACEHOLDER = "<PROJECT_ROOT>";

/** Finds the path of the project in a text, but not a folder next to it whose name starts the same. */
function projectPathPattern(projectRoot: string): RegExp | null {
  const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
  // Any run of slashes: in JSON within a text a backslash is doubled.
  const slashes = "[\\\\/]+";
  const inName = "\\p{L}\\p{N}\\p{M}_~+@$%-";
  const spellings = [path.resolve(projectRoot), realPath(projectRoot)]
    // The longer one first: it can contain the other, as /private/var/x does with /var/x on macOS.
    .sort((a, b) => b.length - a.length)
    .flatMap(root => {
      const names = root.split(path.sep).filter(Boolean);
      // A whole file system (/) is no path to hide.
      if (names.length === 0) return [];
      const body = names
        // Also as in a file URL, with %20 for a space.
        .map(name => [name, encodeURI(name).replace(/[?#]/g, encodeURIComponent)].map(literal).join("|"))
        .map(either => `(?:${either})`)
        .join(slashes);
      // A project can be a whole drive: D:, but not the end of a word.
      if (/^[a-z]:/i.test(root)) return names.length === 1 ? `(?<![\\p{L}\\p{N}])${body}` : body;
      // Not the end of a longer path: /data/srv is not in /srv.
      return `(?<![\\\\/][.${inName}]+[\\\\/]*)${slashes}${body}`;
    });
  if (spellings.length === 0) return null;
  const flags = process.platform === "win32" || process.platform === "darwin" ? "giu" : "gu";
  return new RegExp(`(?:${spellings.join("|")})(?!\\.*[${inName}])`, flags);
}

/** A copy of the JSON value `value` in which a placeholder stands for the path of the project, also in the keys. */
export function hideProjectPath(value: unknown, projectRoot: string): unknown {
  const pattern = projectPathPattern(projectRoot);
  if (!pattern) return value;
  const hide = (part: unknown): unknown => {
    if (typeof part === "string") return part.replace(pattern, PROJECT_PLACEHOLDER);
    if (Array.isArray(part)) return part.map(hide);
    if (!part || typeof part !== "object") return part;
    const entries = new Map<string, unknown>();
    for (const [key, entry] of Object.entries(part)) {
      let name = key.replace(pattern, PROJECT_PLACEHOLDER);
      // Two spellings of one path are still two entries.
      while (entries.has(name)) name += "'";
      entries.set(name, hide(entry));
    }
    return Object.fromEntries(entries);
  };
  return hide(value);
}
