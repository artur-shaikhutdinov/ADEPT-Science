// The daemon keeps the current folder of the program that started it, and Windows looks for a program there before PATH.
// So its own `git`, `python` or `taskkill` could come from a project of someone else.
import { NO_CURRENT_FOLDER } from "../../../packages/harness/src/transports/types.ts";

let setByHost = false;

/**
 * From now on this process looks for a program only in PATH. Node decides by the variables of the process that starts
 * the program, not by the `env` for it, so this covers every start. `where.exe` ignores it: see `findInPath`.
 */
export function ignoreCurrentFolder() {
  // Windows does not look at the value, so one that the user has set does the same and stays.
  if (process.platform !== "win32" || process.env[NO_CURRENT_FOLDER] !== undefined) return;
  process.env[NO_CURRENT_FOLDER] = "1";
  setByHost = true;
}

/** The variables of this process as the user has set them, for the terminals: there Windows works as usual. */
export function userEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (setByHost) delete env[NO_CURRENT_FOLDER];
  return env;
}
