import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ServiceError } from "../../contracts/src/index.ts";

// The working folder of a blind reviewer: new, empty and outside the project, so that an agent that looks around finds
// neither the author's chat nor other reviews. It is no sandbox: the agent can still read every path that the user can.

export type ReviewFolder = {
  dir: string;
  /** Deletes the folder, after its agent has ended. Never fails: a folder that stays is only reported. */
  remove(): Promise<void>;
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

export function createReviewFolder(projectRoot: string): ReviewFolder {
  const parent = realPath(os.tmpdir());
  if (isWithin(realPath(projectRoot), parent)) {
    throw new ServiceError(
      "HARNESS_UNAVAILABLE",
      `A blind reviewer must work outside the project, but the temporary folder ${parent} is in the project`,
    );
  }
  // On Linux and macOS only the user can open it. On Windows it gets the rights of the user's temporary folder.
  const dir = fs.mkdtempSync(path.join(parent, "adept-blind-review-"));
  const made = fs.lstatSync(dir, { bigint: true });
  return {
    dir,
    async remove() {
      try {
        const now = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
        if (!now) return;
        if (!now.isDirectory() || now.dev !== made.dev || now.ino !== made.ino) {
          throw new Error("something else has taken its place");
        }
        // Links in the folder are deleted, not followed. Windows can hold a folder for a moment after its process has ended.
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch (err) {
        console.error(`The folder of a blind reviewer was not deleted (${dir}): ${(err as Error).message}`);
      }
    },
  };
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
