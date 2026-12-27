import os from "node:os";
import path from "node:path";

/** The folder of the host: where it keeps its settings, its keys and its lock. Only the user can write there. */
export function resolveHostDir(explicit?: string): string {
  if (explicit) return path.resolve(explicit);
  if (process.env.ADEPT_HOST_DIR) return path.resolve(process.env.ADEPT_HOST_DIR);
  if (process.env.ADEPT_HOME) return path.resolve(process.env.ADEPT_HOME, "host");
  return path.join(os.homedir(), ".adept", "host");
}
