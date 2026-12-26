// A project can come from somebody else. A link in its `.adept` could lead what the host reads and writes to any place of
// this computer, or to another one. So a project that has one is not opened. Links above the project are the user's own.
import * as fs from "node:fs";
import path from "node:path";
import { ServiceError } from "../../contracts/src/index.ts";

/** Whether the place itself is a link; on Windows also a junction. Where it leads to is not touched. */
export function isLink(place: string): boolean {
  return fs.lstatSync(place, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

/**
 * The folders in which scripts work: `runtime/attempts/<attempt>/out` and its neighbours. A script may leave links there,
 * and the host only deletes these folders, without following a link. So they are checked themselves, but not entered.
 */
const WORK_FOLDER = /^runtime\/[^/]+\/[^/]+\/[^/]+$/;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

/**
 * Whether an entry that `readdir` calls a link leads to another place. Windows calls more than links so: a file or folder
 * that OneDrive manages stays where it is, while a junction to a volume without a drive letter is no link for Node.
 */
function leadsAway(place: string): boolean {
  try {
    if (isLink(place)) return true;
    const parent = fs.realpathSync.native(path.dirname(place));
    return fs.realpathSync.native(place) !== path.join(parent, path.basename(place));
  } catch (error) {
    // What cannot be followed is no place of the project either, unless it is gone by now.
    return codeOf(error) !== "ENOENT";
  }
}

/** The first link below `dir`, as a path from `.adept` with "/". `inside` is the path of `dir`, empty for `.adept`. */
function findLink(dir: string, inside = ""): string | undefined {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    // Not there (any more), or a file: the open itself tells what is wrong with it.
    if (["ENOENT", "ENOTDIR"].includes(codeOf(error) ?? "")) return undefined;
    throw error;
  }
  for (const entry of entries) {
    const marked = entry.isSymbolicLink();
    if (!marked && !entry.isDirectory()) continue;
    const name = inside + entry.name;
    const place = path.join(dir, entry.name);
    if (marked && leadsAway(place)) return name;
    // A marked entry can be a file: then there is nothing in it.
    const found = WORK_FOLDER.test(name) ? undefined : findLink(place, name + "/");
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Refuses a project whose `.adept` is a link or has one in it. It reads only the names in the folders, and has to come
 * before anything in them is opened. What is changed later is not seen: the places that write have checks of their own.
 */
export function refuseLinks(adeptDir: string) {
  const found = isLink(adeptDir) ? "" : findLink(adeptDir);
  if (found === undefined) return;
  throw new ServiceError(
    "PROJECT_HAS_LINK",
    `The project was not opened, because its data folder has a link: ${path.join(adeptDir, found)}. ` +
      "A link can lead out of the project. Put the real file or folder in its place, or delete the link.",
    { link: path.posix.join(path.basename(adeptDir), found) },
  );
}
