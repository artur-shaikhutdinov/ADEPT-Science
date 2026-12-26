// Tells whether this host wrote what a file in a project says: about a process, or about a data file outside the project. A
// project can come from somebody else or be a copy of another one, so the file alone proves nothing: it can name any
// process or file of the user.
import * as fs from "node:fs";
import { createHmac, randomBytes } from "node:crypto";
import { canonical } from "../../contracts/src/index.ts";
import type { ProcessIdentity } from "./process-identity.ts";

/** What reconcile() ends a process by, and the run that it belongs to. */
export type RunClaim = {
  /** The real path of `.adept`: a copy of the project does not own the runs of the original. */
  projectDir: string;
  projectId: string;
  attemptId: string;
  pid: number;
  process?: ProcessIdentity | undefined;
  scopeUnit?: string | undefined;
};

/** For a supervisor without a key of a host: only this process can prove its runs. */
export const ownRunKey = randomBytes(32);

/**
 * The key of a host, kept in `file` outside every project, because the next host must know the runs of this one. A key that
 * cannot be read is replaced; one that cannot be saved lasts as long as this host. Then a run that is left over is not ended.
 */
export function loadRunKey(file: string): Buffer {
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(text)) return Buffer.from(text, "hex");
  } catch {
    // There is none yet, or it cannot be read: a new one is made below.
  }
  const key = randomBytes(32);
  try {
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, key.toString("hex"), { flag: "wx", mode: 0o600 });
  } catch (err) {
    console.error("The key for script runs was not saved: " + (err as Error).message);
  }
  return key;
}

/** The real path of `.adept`, for a proof. */
export function realProjectDir(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    // Some virtual drives of Windows cannot tell it. Then the path has to be the same as when the proof was made.
    return dir;
  }
}

/** For the data file outside the project that the user has linked to a dataset. */
export function dataFileProof(
  key: Buffer,
  link: { projectDir: string; projectId: string; digest: string; file: string },
): string {
  // The name keeps it apart from the proof of a run, which has the same key.
  const parts = ["data-file", link.projectDir, link.projectId, link.digest, link.file];
  return createHmac("sha256", key).update(canonical(parts)).digest("hex");
}

export function runProof(key: Buffer, claim: RunClaim): string {
  const { projectDir, projectId, attemptId, pid } = claim;
  const parts = [projectDir, projectId, attemptId, pid, claim.process ?? null, claim.scopeUnit ?? null];
  return createHmac("sha256", key).update(canonical(parts)).digest("hex");
}
