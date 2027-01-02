import {
  PROJECT_ARCHIVE_MAX_MANIFEST_BYTES,
  PROJECT_ARCHIVE_MIMETYPE,
  PROJECT_ARCHIVE_SUPPORTED_FEATURES,
  PROJECT_ARCHIVE_VERSION,
  projectArchiveManifestV1Schema,
  ServiceError,
  transferEntrySchema,
  type ProjectArchiveManifestV1,
  type TransferEntry,
} from "../../../contracts/src/index.ts";

export const ARCHIVE_CONTROL_FILES = [
  "mimetype",
  "README.md",
  "manifest.json",
  "inventory.ndjson",
  "checksums.sha256",
] as const;

const ARCHIVE_CONTROL_SET = new Set<string>(ARCHIVE_CONTROL_FILES);
const SUPPORTED_FEATURE_SET = new Set<string>(PROJECT_ARCHIVE_SUPPORTED_FEATURES);

/** Maximum byte length for one NDJSON line in `inventory.ndjson` (64 KiB). */
export const MAX_INVENTORY_LINE_BYTES = 64 * 1024;

const ALLOWED_PROJECT_FILE_RE = /^project\/(?:project\.json|threads\.json|events\/seg-\d{6}\.ndjson|streams\/.+)$/;
const ALLOWED_CAS_OBJECT_RE = /^objects\/sha256\/([a-f0-9]{2})\/([a-f0-9]{64})$/;
const ALLOWED_GIT_FILE_RE = /^git\/(?:revisions\.json|project\.bundle)$/;

/**
 * Enforces the fixed `.adept` v1 archive layout (Doc 51 §3 & §5.3).
 * Entries outside this allow-list are rejected before extraction.
 */
export function isAllowedArchivePath(archivePath: string): boolean {
  if (ARCHIVE_CONTROL_SET.has(archivePath)) return true;
  if (ALLOWED_PROJECT_FILE_RE.test(archivePath)) return true;
  const casMatch = ALLOWED_CAS_OBJECT_RE.exec(archivePath);
  if (casMatch) return casMatch[2].startsWith(casMatch[1]);
  if (archivePath.startsWith("workspace/") && archivePath.length > "workspace/".length) {
    // Disallow nested .git or .adept directories inside workspace payload.
    const sub = archivePath.slice("workspace/".length);
    const parts = sub.split("/");
    if (parts.some(p => p.toLowerCase() === ".git" || p.toLowerCase() === ".adept")) return false;
    return true;
  }
  if (ALLOWED_GIT_FILE_RE.test(archivePath)) return true;
  return false;
}

export function isControlArchivePath(archivePath: string): boolean {
  return ARCHIVE_CONTROL_SET.has(archivePath);
}

/**
 * Validates `manifest.json` bytes/object and fails closed on unknown `minReaderVersion`
 * or unknown `requiredFeatures` before any file is written (Doc 51 §3).
 */
export function validateManifestCompatibility(raw: unknown): ProjectArchiveManifestV1 {
  let obj: unknown = raw;
  if (raw instanceof Uint8Array || typeof raw === "string") {
    const byteLen = typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : raw.byteLength;
    if (byteLen > PROJECT_ARCHIVE_MAX_MANIFEST_BYTES) {
      throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", `manifest.json exceeds 1 MiB limit (${byteLen} bytes)`);
    }
    const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
    try {
      obj = JSON.parse(text);
    } catch (err) {
      throw new ServiceError("CORRUPT_STORE", `Invalid manifest.json JSON: ${(err as Error).message}`);
    }
  }

  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    throw new ServiceError("CORRUPT_STORE", "manifest.json must be a JSON object");
  }
  const rec = obj as Record<string, unknown>;

  // Check forward-compatibility gates BEFORE strict schema parsing so newer builds give PROJECT_TOO_NEW.
  if (typeof rec.version === "number" && Number.isInteger(rec.version) && rec.version > PROJECT_ARCHIVE_VERSION) {
    throw new ServiceError(
      "PROJECT_TOO_NEW",
      `Archive container version ${rec.version} is newer than supported version ${PROJECT_ARCHIVE_VERSION}. Update ADEPT Science to open it.`,
      { version: rec.version, supportedVersion: PROJECT_ARCHIVE_VERSION },
    );
  }
  if (
    typeof rec.minReaderVersion === "number" &&
    Number.isInteger(rec.minReaderVersion) &&
    rec.minReaderVersion > PROJECT_ARCHIVE_VERSION
  ) {
    throw new ServiceError(
      "PROJECT_TOO_NEW",
      `Archive requires reader version ${rec.minReaderVersion} (this build supports up to ${PROJECT_ARCHIVE_VERSION}). Update ADEPT Science to open it.`,
      { minReaderVersion: rec.minReaderVersion, supportedVersion: PROJECT_ARCHIVE_VERSION },
    );
  }
  if (Array.isArray(rec.requiredFeatures)) {
    const unsupported = rec.requiredFeatures.filter(
      (f): f is string => typeof f === "string" && !SUPPORTED_FEATURE_SET.has(f),
    );
    if (unsupported.length > 0) {
      throw new ServiceError(
        "PROJECT_TOO_NEW",
        `Archive requires unsupported feature(s): ${unsupported.join(", ")}. Update ADEPT Science to open it.`,
        { unsupportedFeatures: unsupported },
      );
    }
  }

  const parsed = projectArchiveManifestV1Schema.safeParse(obj);
  if (!parsed.success) {
    throw new ServiceError(
      "CORRUPT_STORE",
      `Invalid manifest.json schema: ${parsed.error.issues[0]?.message ?? "invalid"}`,
      {
        issues: parsed.error.issues,
      },
    );
  }
  return parsed.data;
}

export function formatChecksumLine(sha256: string, archivePath: string): string {
  return `${sha256}  ${archivePath}\n`;
}

/**
 * Parses `checksums.sha256` (`<64-hex>  <path>\n`), rejecting duplicates, malformed lines,
 * or self-reference to `checksums.sha256`.
 */
export function parseChecksumsFile(text: string): Map<string, string> {
  const map = new Map<string, string>();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
    if (!match) {
      throw new ServiceError("CORRUPT_STORE", `Malformed line ${i + 1} in checksums.sha256`);
    }
    const [, sha256, entryPath] = match;
    if (entryPath === "checksums.sha256") {
      throw new ServiceError("CORRUPT_STORE", "checksums.sha256 must not reference itself");
    }
    if (map.has(entryPath)) {
      throw new ServiceError("CORRUPT_STORE", `Duplicate entry in checksums.sha256: ${entryPath}`);
    }
    map.set(entryPath, sha256);
  }
  return map;
}

/**
 * Parses and strictly validates one NDJSON line of `inventory.ndjson`.
 */
export function parseInventoryLine(line: string, lineNumber: number): TransferEntry {
  if (Buffer.byteLength(line, "utf8") > MAX_INVENTORY_LINE_BYTES) {
    throw new ServiceError(
      "RESOURCE_LIMIT_EXCEEDED",
      `inventory.ndjson line ${lineNumber} exceeds ${MAX_INVENTORY_LINE_BYTES} bytes`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (err) {
    throw new ServiceError(
      "CORRUPT_STORE",
      `Invalid JSON at inventory.ndjson:${lineNumber}: ${(err as Error).message}`,
    );
  }
  const parsed = transferEntrySchema.safeParse(raw);
  if (!parsed.success) {
    throw new ServiceError(
      "CORRUPT_STORE",
      `Invalid TransferEntry at inventory.ndjson:${lineNumber}: ${parsed.error.issues[0]?.message ?? "schema error"}`,
    );
  }
  const entry = parsed.data;
  // Manifest and inventory must never list themselves (Doc 51 §3).
  if (entry.path === "manifest.json" || entry.path === "inventory.ndjson" || entry.path === "checksums.sha256") {
    throw new ServiceError("CORRUPT_STORE", `inventory.ndjson must not include control file: ${entry.path}`);
  }
  return entry;
}

/**
 * Generates a self-contained human-readable `README.md` embedded in every `.adept` archive
 * so renaming a copy to `.zip` lets any standard archive tool explain layout and verification.
 */
export function buildArchiveReadme(manifest: ProjectArchiveManifestV1): string {
  const lines = [
    "# ADEPT Science Portable Project Archive (`.adept` v1)",
    "",
    "This file is a standard single-volume ZIP / ZIP64 archive (`" + PROJECT_ARCHIVE_MIMETYPE + "`).",
    "You can rename a copy to `.zip` and inspect or extract its contents with any standard ZIP tool.",
    "",
    "## Snapshot Summary",
    "",
    `- **Project ID:** \`${manifest.projectId}\``,
    `- **Journal Sequence (N):** \`${manifest.sequence}\``,
    `- **Container Version:** \`${manifest.version}\` (minimum reader version: \`${manifest.minReaderVersion}\`)`,
    `- **Created At:** \`${manifest.createdAt}\``,
    `- **Entries:** \`${manifest.entryCount}\``,
    `- **Uncompressed Bytes:** \`${manifest.uncompressedBytes}\``,
    `- **External Data Policy:** \`${manifest.policy.externalDataMode}\` (embedded: ${manifest.policy.embeddedExternalCount}, links: ${manifest.policy.linkedExternalCount})`,
    `- **Git Mode:** \`${manifest.policy.gitMode}\``,
    `- **Trust Transferred:** \`false\` (restored projects always open untrusted in \`supervised\` mode)`,
    "",
    "## Archive Layout",
    "",
    "- `mimetype` — uncompressed container identifier (`" + PROJECT_ARCHIVE_MIMETYPE + "`)",
    "- `README.md` — this file",
    "- `manifest.json` — container metadata, policy summary, and exclusions",
    "- `inventory.ndjson` — one JSON object per payload file or external dataset link",
    "- `checksums.sha256` — SHA-256 checksums for every physical file in this archive (except itself)",
    "- `project/` — immutable journal (`project.json`, `events/seg-*.ndjson`), threads, and saved streams",
    "- `objects/sha256/<ab>/<sha256>` — content-addressed scientific objects, manifests, and artifacts",
    "- `workspace/` — portable snapshot of regular workspace files (excluding `.git/`, `.adept/`, caches, and local secrets)",
    "- `git/` — optional `revisions.json` metadata and/or verified self-contained `project.bundle`",
    "",
    "## Integrity Verification",
    "",
    "Verify the archive offline without registering or running anything:",
    "",
    "```bash",
    "adept archive verify <file.adept>",
    "```",
    "",
    "Or extract a `.zip` copy and verify file checksums independently:",
    "",
    "```bash",
    "sha256sum -c checksums.sha256",
    "```",
    "",
    "> Note: Internal checksums verify byte integrity against accidental corruption; they do not authenticate the publisher.",
    "> Local execution trust, credentials, toolchains, and active sessions are intentionally excluded.",
    "",
  ];
  return lines.join("\n");
}
