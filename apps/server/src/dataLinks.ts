import { createHash, createHmac } from "node:crypto";
// Where the data file of a dataset is that was not copied into the project: `.adept/external-<digest>.local`. A project can
// come from somebody else, and on Windows only to look for a file such as `\\server\share\x` already contacts that server.
// So the path counts only with a proof that the user has linked this file to this project with this host.
import fs from "node:fs";
import path from "node:path";
import {
  ServiceError,
  type DatasetDescriptor,
  type MissingExternalDataset,
} from "../../../packages/contracts/src/index.ts";
import { dataFileProof, ownRunKey, realProjectDir } from "../../../packages/execution/src/index.ts";
import { field } from "../../../packages/harness/src/json-field.ts";
import { replaceFile, type Project } from "../../../packages/storage/src/index.ts";

const hostKeys = new WeakMap<Project, Buffer>();

/** Maximum byte size hashed synchronously during fast project-open inspection (larger files are verified asynchronously). */
const SYNC_HASH_LIMIT_BYTES = 64 * 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;

export type ProjectReadOnlyState = {
  readOnly: boolean;
  readOnlyReason?: "EXTERNAL_DATA_MISSING";
  missingExternalDatasets: MissingExternalDataset[];
};

const readOnlyStates = new WeakMap<Project, { sequence: number; state: ProjectReadOnlyState }>();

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

const embeddedCasPath = (p: Project, digest: string) =>
  /^[a-f0-9]{64}$/.test(digest) ? path.join(p.dir, "objects", "sha256", digest.slice(0, 2), digest) : null;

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

/**
 * Resolves a local file for an external (non-packaged) dataset digest: either a host-signed `.local` link,
 * or a verified embedded copy stored under `.adept/objects/sha256/<ab>/<digest>` from a `.adept` restore.
 */
export function resolvedExternalDataFile(p: Project, digest: string): string | null {
  const linked = linkedDataFile(p, digest);
  if (linked) return linked;
  const cas = embeddedCasPath(p, digest);
  if (!cas) return null;
  try {
    const st = fs.lstatSync(cas);
    if (!st.isSymbolicLink() && st.isFile()) return cas;
  } catch {
    // Not embedded in CAS.
  }
  return null;
}

function hashRegularFileBoundedSync(file: string): string {
  const fd = fs.openSync(file, "r");
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Inspects all external (`packaged === false`) datasets in `p`'s journal.
 * - If an embedded CAS object exists for an external digest and is corrupted/tampered, throws `CORRUPT_STORE`
 *   (taking strict priority over `EXTERNAL_DATA_MISSING`, Doc 51 §4.1 / A04).
 * - Otherwise returns read-only state (`EXTERNAL_DATA_MISSING`) when any external dataset lacks verified local bytes.
 */
export function inspectExternalDatasets(p: Project): ProjectReadOnlyState {
  const datasets: DatasetDescriptor[] = [];
  for (const ev of p.events) {
    if (ev.type === "DatasetRegistered" || ev.type === "DatasetRevisionAdded") {
      const d = ev.data?.data as DatasetDescriptor | undefined;
      if (d && d.packaged === false && typeof d.digest === "string") {
        datasets.push(d);
      }
    }
  }
  if (datasets.length === 0) {
    return { readOnly: false, missingExternalDatasets: [] };
  }

  const affectedByDigest = new Map<string, Set<string>>();
  for (const [attemptId, manifest] of p.results.entries()) {
    const add = (h: string) => {
      let set = affectedByDigest.get(h);
      if (!set) {
        set = new Set();
        affectedByDigest.set(h, set);
      }
      set.add(attemptId);
    };
    for (const art of manifest.artifacts) {
      if (art.packaged === false) add(art.digest);
    }
    for (const h of Object.values(manifest.inputDigests)) {
      add(h);
    }
  }

  const missing: MissingExternalDataset[] = [];
  const seen = new Set<string>();
  for (const d of datasets) {
    const key = `${d.datasetId}@${d.revision}:${d.digest}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // 1. Check embedded CAS copy first: a tampered CAS object is always CORRUPT_STORE (priority over EXTERNAL_DATA_MISSING).
    const cas = embeddedCasPath(p, d.digest);
    let resolvedViaEmbeddedCas = false;
    if (cas && fs.existsSync(cas)) {
      let st: fs.Stats;
      try {
        st = fs.lstatSync(cas);
      } catch {
        throw new ServiceError("CORRUPT_STORE", `Embedded dataset object cannot be inspected: ${d.digest}`);
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new ServiceError("CORRUPT_STORE", `Embedded dataset object is not a regular file: ${d.digest}`);
      }
      if (typeof d.bytes === "number" && st.size !== d.bytes) {
        throw new ServiceError("CORRUPT_STORE", `Embedded dataset object size mismatch: ${d.digest}`);
      }
      if (st.size <= SYNC_HASH_LIMIT_BYTES && hashRegularFileBoundedSync(cas) !== d.digest) {
        throw new ServiceError("CORRUPT_STORE", `Embedded dataset object digest mismatch: ${d.digest}`);
      }
      resolvedViaEmbeddedCas = true;
    }
    if (resolvedViaEmbeddedCas) continue;

    // 2. Check host-signed `.local` link.
    const linked = linkedDataFile(p, d.digest);
    let resolvedViaLink = false;
    if (linked) {
      try {
        const st = fs.lstatSync(linked);
        if (
          !st.isSymbolicLink() &&
          st.isFile() &&
          (typeof d.bytes !== "number" || st.size === d.bytes) &&
          (st.size > SYNC_HASH_LIMIT_BYTES || hashRegularFileBoundedSync(linked) === d.digest)
        ) {
          resolvedViaLink = true;
        }
      } catch {
        resolvedViaLink = false;
      }
    }
    if (!resolvedViaLink) {
      missing.push({
        datasetId: d.datasetId,
        revision: d.revision,
        digest: d.digest,
        bytes: String(Math.max(0, Math.trunc(d.bytes ?? 0))),
        label: d.label || d.datasetId,
        affectedResultIds: [...(affectedByDigest.get(d.digest) ?? [])].sort(),
      });
    }
  }

  return missing.length > 0
    ? {
        readOnly: true,
        readOnlyReason: "EXTERNAL_DATA_MISSING",
        missingExternalDatasets: missing,
      }
    : {
        readOnly: false,
        missingExternalDatasets: [],
      };
}

/** Recomputes and caches the project's read-only external-data lock state. */
export function refreshProjectReadOnlyState(p: Project): ProjectReadOnlyState {
  const state = inspectExternalDatasets(p);
  readOnlyStates.set(p, { sequence: p.events.length, state });
  return state;
}

/** Returns the cached read-only external-data lock state for `p` (recomputing if events changed or uncached). */
export function getProjectReadOnlyState(p: Project): ProjectReadOnlyState {
  const cached = readOnlyStates.get(p);
  if (cached && cached.sequence === p.events.length) return cached.state;
  return refreshProjectReadOnlyState(p);
}

/** Throws `EXTERNAL_DATA_MISSING` when the project is locked read-only due to missing external datasets. */
export function assertProjectWritable(p: Project) {
  const state = getProjectReadOnlyState(p);
  if (state.readOnly) {
    throw new ServiceError(
      "EXTERNAL_DATA_MISSING",
      "Project is read-only until all missing external datasets are rebound with verified local files",
      {
        readOnly: true,
        readOnlyReason: state.readOnlyReason,
        missingExternalDatasets: state.missingExternalDatasets,
      },
    );
  }
}
