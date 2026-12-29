import { createHmac } from "node:crypto";
// Where the data file of a dataset is that was not copied into the project: `.adept/external-<digest>.local`. A project can
// come from somebody else, and on Windows only to look for a file such as `\\server\share\x` already contacts that server.
// So the path counts only with a proof that the user has linked this file to this project with this host.
import fs from "node:fs";
import path from "node:path";
import { dataFileProof, ownRunKey, realProjectDir } from "../../../packages/execution/src/index.ts";
import { field } from "../../../packages/harness/src/json-field.ts";
import { replaceFile, type Project } from "../../../packages/storage/src/index.ts";

const hostKeys = new WeakMap<Project, Buffer>();

/** Gives the project the key of its host (see `loadRunKey`). Without it a link lasts as long as this process. */
export function setHostKey(p: Project, key: Buffer) {
  hostKeys.set(p, key);
}

export function leanReceiptSignature(p: Project, body: string) {
  return createHmac("sha256", hostKeys.get(p) ?? ownRunKey)
    .update(JSON.stringify(["lean-audit", realProjectDir(p.dir), p.projectId, body]))
    .digest("hex");
}

const place = (p: Project, digest: string) => path.join(p.dir, "external-" + digest + ".local");

const proofOf = (p: Project, digest: string, file: string) =>
  dataFileProof(hostKeys.get(p) ?? ownRunKey, {
    projectDir: realProjectDir(p.dir),
    projectId: p.projectId,
    digest,
    file,
  });

/** Records that the user has chosen `file` for the data with this digest. */
export function linkDataFile(p: Project, digest: string, file: string) {
  const full = path.resolve(file);
  replaceFile(place(p, digest), JSON.stringify({ file: full, proof: proofOf(p, digest, full) }));
}

/**
 * The file that was linked to the data with this digest, or null. A file that an older host has linked, or in a project
 * that was moved or copied since then, has no valid proof. Nothing is asked about it: the user has to link it again.
 */
export function linkedDataFile(p: Project, digest: string): string | null {
  const saved = place(p, digest);
  let link: unknown;
  try {
    if (!fs.lstatSync(saved).isFile()) return null;
    link = JSON.parse(fs.readFileSync(saved, "utf8"));
  } catch {
    // None yet, or only a path, as an older host has written it.
    return null;
  }
  const file = field(link, "file");
  return typeof file === "string" && field(link, "proof") === proofOf(p, digest, file) ? file : null;
}
