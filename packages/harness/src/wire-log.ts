import * as fs from "node:fs";
import path from "node:path";
import { logFailure } from "../../contracts/src/index.ts";

// The wire logs of a project, one for each session, are for finding errors: `harness.wire.read` gives them out, and nothing
// else needs them. So they may lose what is old, but never a record of a turn that runs.

const EXTENSION = ".ndjson";
/** Above this size the next turn goes on in a new file. The one before it stays as `.old`, until the next change. */
export const WIRE_LOG_LIMIT = 8 * 1024 * 1024;
/** For all sessions of a project together. */
export const WIRE_FOLDER_LIMIT = 256 * 1024 * 1024;

export const wireLogOf = (dir: string, sessionId: string) => path.join(dir, sessionId + EXTENSION);
/** Where the records before those in `file` are. */
export const olderWireLog = (file: string) => file + ".old";

/** Only between two turns. */
export function limitWireLog(file: string) {
  try {
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > WIRE_LOG_LIMIT)
      fs.renameSync(file, olderWireLog(file));
  } catch (error) {
    // The turn matters more than the size of its log. The next one tries it again.
    logFailure("WIRE_LOG_NOT_LIMITED", file, error);
  }
}

/** Deletes the oldest logs above the limit of the folder, but none of the sessions in `live`. */
export function limitWireFolder(dir: string, live: Iterable<string>) {
  try {
    // Windows and macOS do not tell two names apart that differ only in case.
    const names = (file: string) => [file, olderWireLog(file)].map(name => path.basename(name).toLowerCase());
    const kept = new Set([...live].flatMap(sessionId => names(wireLogOf(dir, sessionId))));
    const logs = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && /\.ndjson(\.old)?$/i.test(entry.name))
      .flatMap(({ name }) => {
        const file = path.join(dir, name);
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        return stat ? [{ file, name, size: stat.size, changedAt: stat.mtimeMs }] : [];
      })
      .sort((a, b) => a.changedAt - b.changedAt);
    let size = logs.reduce((sum, log) => sum + log.size, 0);
    for (const log of logs) {
      if (size <= WIRE_FOLDER_LIMIT) break;
      if (kept.has(log.name.toLowerCase())) continue;
      fs.rmSync(log.file, { force: true });
      size -= log.size;
    }
  } catch (error) {
    logFailure("WIRE_LOG_NOT_LIMITED", dir, error);
  }
}
