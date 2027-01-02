import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash, hash as oneShotHash, randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import {
  canonical,
  digest,
  LEGACY_JSON_ARCHIVE_MAX_BYTES,
  PROJECT_ARCHIVE_FORMAT,
  PROJECT_ARCHIVE_MAX_MANIFEST_BYTES,
  PROJECT_ARCHIVE_MIMETYPE,
  PROJECT_ARCHIVE_VERSION,
  ServiceError,
  transferOptionsSchema,
  type ArchiveExclusionSummary,
  type ArchiveInspectResult,
  type ArchiveSkillSummary,
  type ArchiveVerifyResult,
  type DatasetDescriptor,
  type DetectedArchiveFormat,
  type EventRecord,
  type ExternalDataPlanItem,
  type MissingExternalDataset,
  type ProjectArchiveManifestV1,
  type RestoreCategoryItem,
  type RestoreReport,
  type ResultManifest,
  type TransferEntry,
  type TransferFormat,
  type TransferGitPlanInfo,
  type TransferIssue,
  type TransferOptions,
  type TransferOptionsInput,
  type TransferPhase,
  type TransferPlan,
  type TransferProgress,
} from "../../../contracts/src/index.ts";
import { transferredSkills } from "../../../domain/src/skill-selection.ts";
import { Project, publishFile, syncDir } from "../index.ts";
import {
  buildArchiveReadme,
  formatChecksumLine,
  isAllowedArchivePath,
  isControlArchivePath,
  MAX_INVENTORY_LINE_BYTES,
  parseInventoryLine,
  validateManifestCompatibility,
} from "./manifest.ts";
import {
  scanFileForSecrets,
  scanTextForSecrets,
  SECRET_SCAN_VERSION,
  secretFindingsToIssues,
  type SecretFinding,
} from "./secrets.ts";
import {
  classifyCompressionMethod,
  computeFileSha256,
  DEFAULT_ZIP_LIMITS,
  validateArchiveEntryPath,
  ZIP_CHUNK_SIZE,
  ZIP_METHOD_DEFLATE,
  ZIP_METHOD_STORE,
  Zip64Reader,
  Zip64Writer,
  type ZipLimits,
} from "./zip.ts";

const execFileAsync = promisify(execFile);

const MOD_256_MASK = (1n << 256n) - 1n;
const PLAN_TTL_MS = 15 * 60 * 1000;
const SEGMENT_FILE_RE = /^seg-(\d{6})\.ndjson$/;

const EXCLUDED_WORKSPACE_DIRS = new Set([
  ".git",
  ".adept",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".cache",
  "dist",
  "target",
]);

const EXCLUDED_FILE_PATTERNS: Array<{
  category: string;
  reason: string;
  test: (name: string, rel: string) => boolean;
}> = [
  {
    category: "local-database",
    reason: "Derived SQLite databases, locks, and WAL files are rebuilt locally on restore.",
    test: name => /^(?:writer|index)\.sqlite(?:-wal|-shm)?$/i.test(name) || /\.sqlite(?:-wal|-shm)$/i.test(name),
  },
  {
    category: "host-local-state",
    reason: "Host-local trust, credentials, caches, and temporary staging files are never portable.",
    test: name =>
      /^(?:trust\.json|host-config\.json|projects\.json|snapshot-head\.json|external-[a-f0-9]{64}\.local|\.DS_Store|Thumbs\.db)$/i.test(
        name,
      ) || /\.(?:tmp|part|upload)$/i.test(name),
  },
  {
    category: "secret-key-files",
    reason: "Environment files and private key files are excluded by default to prevent credential leaks.",
    test: name =>
      /^\.env(?:\..+)?$/i.test(name) ||
      /\.(?:pem|key|p12|pfx|kdbx)$/i.test(name) ||
      /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i.test(name),
  },
];

const RESTRICTED_LICENSE_RE =
  /\b(restricted|internal-only|no-redistribute|confidential|proprietary|do-not-distribute)\b/i;

export type ExternalDatasetResolver = (digest: string) => string | null;

type CapturedSegment = {
  name: string;
  filePath: string;
  maxBytes: bigint;
  prefixSha256: string;
  eventCount: number;
};

type CapturedFile = {
  archivePath: string;
  relPath: string;
  filePath: string;
  bytes: bigint;
  mtimeMs: number;
  mode: number;
  maxBytes?: bigint;
  sha256?: string;
  prefixSha256?: string;
  prefixShaBytes?: bigint;
};

export type CapturedSnapshot = {
  projectId: string;
  projectRoot: string;
  projectDir: string;
  sequence: number;
  maxEventSchema: number;
  projectJson: { filePath: string; bytes: bigint; sha256: string };
  segments: CapturedSegment[];
  threadsFile: { filePath: string; bytes: bigint; sha256: string } | null;
  streamFiles: CapturedFile[];
  casDigests: Array<{ digest: string; filePath: string; bytes: bigint }>;
  workspaceFiles: CapturedFile[];
  externalDatasets: ExternalDataPlanItem[];
  externalFilePaths: Map<string, string>;
  git: TransferGitPlanInfo;
  skills: ArchiveSkillSummary[];
  activeAttemptIds: string[];
  exclusions: ArchiveExclusionSummary[];
  issues: TransferIssue[];
  options: TransferOptions;
  policyDigest: string;
  inventoryDigest: string;
  planDigest: string;
  secretScanPassed: boolean;
};

export type PlanExportOptions = {
  format?: TransferFormat;
  options?: TransferOptionsInput;
  destPath?: string;
  handleId?: string;
  destHandleId?: string;
  resolveExternalDatasetFile?: ExternalDatasetResolver;
  producerVersion?: string;
  signal?: AbortSignal;
};

export type ExportArchiveOptions = {
  plan?: TransferPlan;
  snapshot?: CapturedSnapshot;
  options?: TransferOptionsInput;
  resolveExternalDatasetFile?: ExternalDatasetResolver;
  producerVersion?: string;
  operationId?: string;
  signal?: AbortSignal;
  onProgress?: (progress: TransferProgress) => void;
  onPinDigests?: (digests: ReadonlySet<string>) => void;
  onUnpinDigests?: (digests: ReadonlySet<string>) => void;
};

export type RestoreArchiveOptions = {
  operationId?: string;
  signal?: AbortSignal;
  limits?: ZipLimits;
  onProgress?: (progress: TransferProgress) => void;
  onEmbeddedExternalData?: (
    project: Project,
    info: { datasetId: string; revision: number; digest: string; objectPath: string },
  ) => void;
};

function addMultisetHash(acc: bigint, key: string): bigint {
  const h = BigInt("0x" + oneShotHash("sha256", key, "hex"));
  return (acc + h) & MOD_256_MASK;
}

function hash64Path(p: string): bigint {
  const MASK64 = 0xffffffffffffffffn;
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < p.length; i++) {
    h = ((h ^ BigInt(p.charCodeAt(i))) * 0x100000001b3n) & MASK64;
  }
  h ^= h >> 33n;
  h = (h * 0xff51afd7ed558ccdn) & MASK64;
  h ^= h >> 33n;
  return h;
}

function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new ServiceError("CANCEL_BLOCKED", "Transfer operation was cancelled", { cancelled: true });
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function hashFilePrefix(
  filePath: string,
  maxBytes?: bigint,
  signal?: AbortSignal,
): Promise<{ sha256: string; bytes: bigint }> {
  const fh = await fs.promises.open(filePath, "r");
  const buf = Buffer.allocUnsafe(ZIP_CHUNK_SIZE);
  const sha = createHash("sha256");
  let bytes = 0n;
  try {
    const stat = await fh.stat();
    const limit = maxBytes !== undefined && maxBytes < BigInt(stat.size) ? maxBytes : BigInt(stat.size);
    let remaining = limit;
    let pos = 0n;
    while (remaining > 0n) {
      checkAbort(signal);
      const want = Number(remaining < BigInt(buf.length) ? remaining : BigInt(buf.length));
      const { bytesRead } = await fh.read(buf, 0, want, Number(pos));
      if (bytesRead === 0) break;
      sha.update(buf.subarray(0, bytesRead));
      pos += BigInt(bytesRead);
      bytes += BigInt(bytesRead);
      remaining -= BigInt(bytesRead);
    }
    return { sha256: sha.digest("hex"), bytes };
  } finally {
    await fh.close();
  }
}

function isolatedGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    SYSTEMROOT: process.env.SYSTEMROOT ?? "",
    WINDIR: process.env.WINDIR ?? "",
    TEMP: process.env.TEMP ?? os.tmpdir(),
    TMP: process.env.TMP ?? os.tmpdir(),
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    HOME: os.tmpdir(),
    USERPROFILE: os.tmpdir(),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "",
    LC_ALL: "C",
  };
}

async function runIsolatedGit(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  checkAbort(signal);
  const safeArgs = [
    "-c",
    "core.hooksPath=",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "protocol.file.allow=never",
    "-c",
    "core.autocrlf=false",
    "-c",
    "safe.directory=*",
    ...args,
  ];
  const res = await execFileAsync("git", safeArgs, {
    cwd,
    env: isolatedGitEnv(),
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    signal,
  });
  return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
}

/**
 * Detects whether `archivePath` is a `.adept` ZIP64 container, a legacy JSON schema 2 file,
 * or a directory transfer snapshot by inspecting type, size, and magic bytes (never falling back
 * to JSON after a ZIP error — Doc 51 §5.0).
 */
export async function detectArchiveFormat(archivePath: string): Promise<DetectedArchiveFormat> {
  const resolved = path.resolve(archivePath);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new ServiceError("PROJECT_NOT_FOUND", `Archive not found: ${path.basename(resolved)}`);
    }
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new ServiceError("PROJECT_HAS_LINK", "Archive path must not be a symbolic link");
  }
  if (stat.isDirectory()) return "directory";
  if (!stat.isFile()) {
    throw new ServiceError("CORRUPT_STORE", "Archive path is neither a regular file nor a directory");
  }
  if (stat.size < 2) {
    throw new ServiceError("CORRUPT_STORE", "Archive file is empty or truncated");
  }

  const fh = await fs.promises.open(resolved, "r");
  try {
    const head = Buffer.alloc(Math.min(32, stat.size));
    await fh.read(head, 0, head.length, 0);
    // Standard ZIP Local File Header (PK\x03\x04) or empty ZIP EOCD (PK\x05\x06).
    if (
      head.length >= 4 &&
      head[0] === 0x50 &&
      head[1] === 0x4b &&
      ((head[2] === 0x03 && head[3] === 0x04) || (head[2] === 0x05 && head[3] === 0x06))
    ) {
      return "adept-zip";
    }
    // Check for legacy JSON object (`{` after optional UTF-8 BOM and whitespace).
    let off = 0;
    if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) off = 3;
    while (
      off < head.length &&
      (head[off] === 0x20 || head[off] === 0x09 || head[off] === 0x0a || head[off] === 0x0d)
    ) {
      off++;
    }
    if (off < head.length && head[off] === 0x7b) {
      if (stat.size > LEGACY_JSON_ARCHIVE_MAX_BYTES) {
        throw new ServiceError(
          "RESOURCE_LIMIT_EXCEEDED",
          `Legacy JSON archive exceeds ${LEGACY_JSON_ARCHIVE_MAX_BYTES} byte limit`,
        );
      }
      return "legacy-json";
    }
    throw new ServiceError("CORRUPT_STORE", "Unrecognized archive format (expected .adept ZIP or legacy JSON)");
  } finally {
    await fh.close();
  }
}

/**
 * Collects external (non-packaged) dataset revisions from the project journal and maps each
 * to local availability, distribution rights, and affected result attempt IDs.
 */
export function collectExternalDatasetStates(
  project: Project,
  resolveExternalDatasetFile?: ExternalDatasetResolver,
  upToSeq: number = project.events.length,
  choices: ReadonlyArray<{ datasetId: string; revision: number; digest: string; mode: "link" | "embed" }> = [],
): { items: ExternalDataPlanItem[]; filePaths: Map<string, string> } {
  const events = project.events.slice(0, upToSeq);
  const datasets: DatasetDescriptor[] = [];
  for (const e of events) {
    if (e.type === "DatasetRegistered" || e.type === "DatasetRevisionAdded") {
      const d = e.data?.data as DatasetDescriptor | undefined;
      if (d && d.packaged === false && typeof d.digest === "string") {
        datasets.push(d);
      }
    }
  }

  // Map digest -> affected attempt IDs across committed results.
  const affectedByDigest = new Map<string, Set<string>>();
  for (const [attemptId, manifest] of project.results.entries()) {
    const addAffected = (h: string) => {
      let set = affectedByDigest.get(h);
      if (!set) {
        set = new Set();
        affectedByDigest.set(h, set);
      }
      set.add(attemptId);
    };
    for (const art of manifest.artifacts) {
      if (art.packaged === false) addAffected(art.digest);
    }
    for (const h of Object.values(manifest.inputDigests)) {
      addAffected(h);
    }
  }

  const filePaths = new Map<string, string>();
  const items: ExternalDataPlanItem[] = [];
  const seenKey = new Set<string>();

  for (const d of datasets) {
    const key = `${d.datasetId}@${d.revision}:${d.digest}`;
    if (seenKey.has(key)) continue;
    seenKey.add(key);

    const resolved = resolveExternalDatasetFile?.(d.digest) ?? null;
    let available = false;
    if (resolved) {
      try {
        const st = fs.lstatSync(resolved);
        if (st.isFile() && !st.isSymbolicLink() && st.size === d.bytes) {
          available = true;
          filePaths.set(d.digest, resolved);
        }
      } catch {
        available = false;
      }
    }
    const license = d.license ?? "";
    const distributionAllowed = !RESTRICTED_LICENSE_RE.test(license);
    const chosen = choices.find(c => c.datasetId === d.datasetId && c.revision === d.revision && c.digest === d.digest);
    const selectedMode = chosen?.mode ?? "link";

    items.push({
      datasetId: d.datasetId,
      revision: d.revision,
      digest: d.digest,
      bytes: String(Math.max(0, Math.trunc(d.bytes))),
      label: d.label || d.datasetId,
      license,
      available,
      distributionAllowed,
      selectedMode,
      affectedResultIds: [...(affectedByDigest.get(d.digest) ?? [])].sort(),
    });
  }

  return { items, filePaths };
}

async function inspectGitState(
  projectRoot: string,
  selectedMode: "none" | "revisions" | "bundle",
  requestedRefs?: readonly string[],
  signal?: AbortSignal,
): Promise<{ info: TransferGitPlanInfo; issues: TransferIssue[]; revisionsPayload: Record<string, unknown> | null }> {
  const issues: TransferIssue[] = [];
  const emptyInfo: TransferGitPlanInfo = {
    available: false,
    isRepo: false,
    head: null,
    branch: null,
    dirty: false,
    dirtyCount: 0,
    worktreeCount: 0,
    hasLfs: false,
    hasSubmodules: false,
    selectedMode: "none",
    refs: [],
  };

  try {
    await runIsolatedGit(projectRoot, ["--version"], signal);
  } catch {
    if (selectedMode === "bundle") {
      issues.push({
        code: "GIT_UNAVAILABLE",
        severity: "error",
        blocking: true,
        message: "Git is not installed on this workstation; disable Git bundle option to export a standard snapshot.",
      });
    }
    return { info: emptyInfo, issues, revisionsPayload: null };
  }

  // Only treat as a Git repo if `.git` belongs to this project directory (not an ancestor folder).
  const dotGit = path.join(projectRoot, ".git");
  const hasLocalGit = fs.existsSync(dotGit);
  if (!hasLocalGit) {
    return {
      info: { ...emptyInfo, available: true, isRepo: false, selectedMode: "none" },
      issues,
      revisionsPayload: null,
    };
  }

  let head: string | null = null;
  let branch: string | null = null;
  try {
    const rev = await runIsolatedGit(projectRoot, ["rev-parse", "--verify", "HEAD"], signal);
    head = rev.stdout.trim() || null;
  } catch {
    head = null;
  }
  try {
    const br = await runIsolatedGit(projectRoot, ["symbolic-ref", "--short", "HEAD"], signal);
    branch = br.stdout.trim() || null;
  } catch {
    branch = null;
  }

  let dirtyFiles: string[] = [];
  try {
    const status = await runIsolatedGit(projectRoot, ["status", "--porcelain=v1", "-z"], signal);
    dirtyFiles = status.stdout.split("\0").filter(Boolean);
  } catch {
    dirtyFiles = [];
  }
  const dirty = dirtyFiles.length > 0;
  if (dirty) {
    issues.push({
      code: "GIT_DIRTY_TREE",
      severity: "warning",
      blocking: false,
      message: `Working tree has ${dirtyFiles.length} uncommitted or untracked change(s); workspace snapshot preserves current files.`,
    });
  }

  let worktreeCount = 1;
  try {
    const wt = await runIsolatedGit(projectRoot, ["worktree", "list", "--porcelain"], signal);
    const count = wt.stdout.split(/\r?\n/).filter(line => line.startsWith("worktree ")).length;
    worktreeCount = Math.max(1, count);
  } catch {
    worktreeCount = 1;
  }
  if (worktreeCount > 1) {
    issues.push({
      code: "GIT_WORKTREE_ACTIVE",
      severity: "warning",
      blocking: false,
      message: `${worktreeCount - 1} active Git worktree(s) detected; worktree admin paths are excluded from the archive.`,
    });
  }

  const hasSubmodules = fs.existsSync(path.join(projectRoot, ".gitmodules"));
  if (hasSubmodules) {
    issues.push({
      code: "GIT_SUBMODULE",
      severity: "warning",
      blocking: false,
      message: "Git submodules detected (.gitmodules); submodule repositories are referenced by commit, not embedded.",
    });
  }

  let hasLfs = fs.existsSync(path.join(dotGit, "lfs"));
  if (!hasLfs) {
    const gitattrs = path.join(projectRoot, ".gitattributes");
    if (fs.existsSync(gitattrs)) {
      try {
        const text = await fs.promises.readFile(gitattrs, "utf8");
        if (/filter=lfs\b/.test(text)) hasLfs = true;
      } catch {
        // Ignore unreadable .gitattributes.
      }
    }
  }
  if (hasLfs) {
    issues.push({
      code: "GIT_LFS_POINTER",
      severity: "warning",
      blocking: false,
      message: "Git LFS pointers detected; LFS pointer files are not counted as embedded binary datasets.",
    });
  }

  // Collect safe local refs only (never remotes or credentials).
  const allSafeRefs: Array<{ ref: string; commit: string }> = [];
  try {
    const refsOut = await runIsolatedGit(
      projectRoot,
      ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"],
      signal,
    );
    for (const line of refsOut.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const space = trimmed.indexOf(" ");
      if (space <= 0) continue;
      const ref = trimmed.slice(0, space);
      const commit = trimmed.slice(space + 1);
      if (/^refs\/(?:heads|tags)\/[^\x00-\x1f\x7f ~^:?*[\\]+$/.test(ref) && /^[a-f0-9]{40,64}$/.test(commit)) {
        allSafeRefs.push({ ref, commit });
      }
    }
  } catch {
    // Empty repo with no refs yet.
  }

  const chosenRefs =
    requestedRefs && requestedRefs.length > 0
      ? allSafeRefs.filter(r => requestedRefs.includes(r.ref)).map(r => r.ref)
      : allSafeRefs.map(r => r.ref);

  const effectiveMode = selectedMode === "bundle" && chosenRefs.length === 0 ? "revisions" : selectedMode;
  const info: TransferGitPlanInfo = {
    available: true,
    isRepo: true,
    head,
    branch,
    dirty,
    dirtyCount: dirtyFiles.length,
    worktreeCount,
    hasLfs,
    hasSubmodules,
    selectedMode: effectiveMode,
    refs: chosenRefs,
  };

  const revisionsPayload =
    effectiveMode === "none"
      ? null
      : {
          schema: 1,
          head,
          branch,
          dirty,
          dirtyCount: dirtyFiles.length,
          worktreeCount,
          hasLfs,
          hasSubmodules,
          refs: allSafeRefs.filter(r => chosenRefs.includes(r.ref)),
          bundleIncluded: effectiveMode === "bundle",
        };

  return { info, issues, revisionsPayload };
}

async function scanGitReachableSecrets(
  projectRoot: string,
  refs: readonly string[],
  signal?: AbortSignal,
): Promise<SecretFinding[]> {
  if (refs.length === 0) return [];
  const findings: SecretFinding[] = [];
  const seen = new Set<string>();

  // Scan commit messages & tag messages across reachable history.
  try {
    const logRes = await runIsolatedGit(projectRoot, ["log", "--format=%H%x00%B%x1e", ...refs], signal);
    for (const rec of logRes.stdout.split("\x1e")) {
      const nul = rec.indexOf("\0");
      if (nul <= 0) continue;
      const commitHash = rec.slice(0, nul).trim();
      const body = rec.slice(nul + 1);
      for (const f of scanTextForSecrets(body, `git:commit:${commitHash.slice(0, 12)}`, false, "git:bundle")) {
        const key = `${f.category}:${f.subjectId}`;
        if (!seen.has(key)) {
          seen.add(key);
          findings.push(f);
        }
      }
    }
  } catch {
    // Ignore if git log cannot run on empty ref set.
  }

  // Scan reachable blobs (bounded to reasonable text/source blobs <= 2 MiB each).
  try {
    const revList = await runIsolatedGit(projectRoot, ["rev-list", "--objects", ...refs], signal);
    const blobIds: Array<{ oid: string; label: string }> = [];
    for (const line of revList.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const sp = trimmed.indexOf(" ");
      if (sp > 0) {
        const oid = trimmed.slice(0, sp);
        const label = trimmed.slice(sp + 1);
        if (/^[a-f0-9]{40,64}$/.test(oid) && label) {
          blobIds.push({ oid, label });
        }
      }
    }
    const maxBlobsToScan = Math.min(blobIds.length, 2000);
    for (let i = 0; i < maxBlobsToScan; i++) {
      checkAbort(signal);
      const { oid, label } = blobIds[i];
      try {
        const typeRes = await runIsolatedGit(projectRoot, ["cat-file", "-t", oid], signal);
        if (typeRes.stdout.trim() !== "blob") continue;
        const sizeRes = await runIsolatedGit(projectRoot, ["cat-file", "-s", oid], signal);
        const sz = Number(sizeRes.stdout.trim());
        if (!Number.isFinite(sz) || sz <= 0 || sz > 2 * 1024 * 1024) continue;
        const contentRes = await runIsolatedGit(projectRoot, ["cat-file", "-p", oid], signal);
        for (const f of scanTextForSecrets(
          contentRes.stdout,
          `git:blob:${oid.slice(0, 12)} (${label})`,
          false,
          "git:bundle",
        )) {
          const key = `${f.category}:${oid}`;
          if (!seen.has(key)) {
            seen.add(key);
            findings.push(f);
          }
        }
      } catch {
        // Non-UTF8 or inaccessible blob skipped safely.
      }
    }
  } catch {
    // Ignore rev-list failure.
  }

  return findings;
}

async function unbundleAndFsckBareRepo(
  bareDir: string,
  bundlePath: string,
  expectedRefs?: readonly string[],
  signal?: AbortSignal,
): Promise<string[]> {
  await runIsolatedGit(bareDir, ["init", "--bare", "--quiet"], signal);
  await runIsolatedGit(bareDir, ["bundle", "verify", bundlePath], signal);
  const unbundled = await runIsolatedGit(bareDir, ["bundle", "unbundle", bundlePath], signal);
  const refPairs: Array<{ oid: string; ref: string }> = [];
  for (const line of unbundled.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const [oid, ref] = parts;
    if (/^[a-f0-9]{40,64}$/.test(oid) && /^refs\/(?:heads|tags)\/[^\x00-\x1f\x7f ~^:?*[\\]+$/.test(ref)) {
      refPairs.push({ oid, ref });
    }
  }
  const listedSet = new Set(refPairs.map(p => p.ref));
  if (expectedRefs) {
    for (const ref of expectedRefs) {
      if (!listedSet.has(ref)) {
        throw new ServiceError("CORRUPT_STORE", `Git bundle missing expected ref: ${ref}`);
      }
    }
  }
  if (refPairs.length === 0) {
    throw new ServiceError("CORRUPT_STORE", "Git bundle contains no valid local refs");
  }
  for (const { oid, ref } of refPairs) {
    await runIsolatedGit(bareDir, ["update-ref", ref, oid], signal);
  }
  await runIsolatedGit(bareDir, ["fsck", "--full", "--strict"], signal);
  return refPairs.map(p => p.ref);
}

async function createAndVerifyGitBundle(
  projectRoot: string,
  refs: readonly string[],
  bundlePath: string,
  signal?: AbortSignal,
): Promise<void> {
  if (refs.length === 0) {
    throw new ServiceError("INVALID_REQUEST", "Cannot create Git bundle with zero selected refs");
  }
  await runIsolatedGit(projectRoot, ["bundle", "create", bundlePath, ...refs], signal);

  // Verify bundle in a completely isolated empty bare repository + git fsck (Doc 51 §4.2).
  const verifyDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "adept-git-verify-"));
  try {
    await unbundleAndFsckBareRepo(verifyDir, bundlePath, refs, signal);
  } finally {
    await fs.promises.rm(verifyDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Restores an archived `git/project.bundle` into a brand-new isolated bare repository without
 * touching the workspace tree, original index, hooks, filters, remotes, or network (Doc 51 §4.2).
 */
export async function restoreGitBundleIsolated(
  bundlePath: string,
  targetDir: string,
  opts: { signal?: AbortSignal } = {},
): Promise<{ targetDir: string; refs: string[]; fsckOk: boolean }> {
  checkAbort(opts.signal);
  const resolvedBundle = path.resolve(bundlePath);
  const resolvedTarget = path.resolve(targetDir);
  if (fs.existsSync(resolvedTarget)) {
    throw new ServiceError("INVALID_REQUEST", `Target directory already exists: ${path.basename(resolvedTarget)}`, {
      fileProblem: "exists",
      file: path.basename(resolvedTarget),
    });
  }
  const staging = await fs.promises.mkdtemp(path.join(path.dirname(resolvedTarget), ".adept-git-restore-"));
  try {
    const refs = await unbundleAndFsckBareRepo(staging, resolvedBundle, undefined, opts.signal);
    await fs.promises.rename(staging, resolvedTarget);
    syncDir(path.dirname(resolvedTarget));
    return { targetDir: resolvedTarget, refs, fsckOk: true };
  } catch (err) {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

async function captureEventSegments(
  projectDir: string,
  sequence: number,
  signal?: AbortSignal,
): Promise<CapturedSegment[]> {
  const eventsDir = path.join(projectDir, "events");
  if (!fs.existsSync(eventsDir)) return [];
  const names = (await fs.promises.readdir(eventsDir))
    .filter(n => SEGMENT_FILE_RE.test(n))
    .sort((a, b) => Number(SEGMENT_FILE_RE.exec(a)![1]) - Number(SEGMENT_FILE_RE.exec(b)![1]));

  const segments: CapturedSegment[] = [];
  let remainingEvents = sequence;

  for (const name of names) {
    checkAbort(signal);
    if (remainingEvents <= 0) break;
    const filePath = path.join(eventsDir, name);
    const lstat = await fs.promises.lstat(filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new ServiceError("PROJECT_HAS_LINK", `Journal segment is not a regular file: events/${name}`);
    }
    // Scan line boundaries to clip strictly at sequence N without loading entire huge segments into RAM.
    const fh = await fs.promises.open(filePath, "r");
    const buf = Buffer.allocUnsafe(ZIP_CHUNK_SIZE);
    const sha = createHash("sha256");
    let pos = 0n;
    let eventsInSeg = 0;
    try {
      while (remainingEvents > 0) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, Number(pos));
        if (bytesRead === 0) break;
        let consumed = 0;
        for (let i = 0; i < bytesRead; i++) {
          if (buf[i] === 0x0a) {
            eventsInSeg++;
            remainingEvents--;
            consumed = i + 1;
            if (remainingEvents === 0) break;
          }
        }
        const sliceEnd = remainingEvents === 0 ? consumed : bytesRead;
        sha.update(buf.subarray(0, sliceEnd));
        pos += BigInt(sliceEnd);
        if (remainingEvents === 0) break;
      }
    } finally {
      await fh.close();
    }
    if (eventsInSeg > 0) {
      segments.push({
        name,
        filePath,
        maxBytes: pos,
        prefixSha256: sha.digest("hex"),
        eventCount: eventsInSeg,
      });
    }
  }

  if (remainingEvents !== 0) {
    throw new ServiceError("CORRUPT_STORE", `Journal segments ended before sequence ${sequence}`);
  }
  return segments;
}

async function walkStreams(
  projectDir: string,
  excludedOptional: ReadonlySet<string>,
  exclusions: Map<string, { count: number; bytes: bigint; reason: string; samples: string[] }>,
  signal?: AbortSignal,
): Promise<CapturedFile[]> {
  const streamsRoot = path.join(projectDir, "streams");
  if (!fs.existsSync(streamsRoot)) return [];
  const out: CapturedFile[] = [];

  const recordExcl = (cat: string, reason: string, bytes: bigint, sample: string) => {
    let rec = exclusions.get(cat);
    if (!rec) {
      rec = { count: 0, bytes: 0n, reason, samples: [] };
      exclusions.set(cat, rec);
    }
    rec.count++;
    rec.bytes += bytes;
    if (rec.samples.length < 16) rec.samples.push(sample);
  };

  async function walk(dir: string, relPrefix: string) {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      checkAbort(signal);
      const full = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const lstat = await fs.promises.lstat(full);
      if (lstat.isSymbolicLink()) {
        recordExcl("symlinks", "Symbolic links are excluded from portable archives.", 0n, `project/streams/${rel}`);
        continue;
      }
      if (lstat.isDirectory()) {
        await walk(full, rel);
        continue;
      }
      if (!lstat.isFile()) continue;
      if (excludedOptional.has(`stream:${rel}`) || excludedOptional.has(`project/streams/${rel}`)) {
        recordExcl(
          "user-excluded-stream",
          "Optional stream file excluded by user transfer plan.",
          BigInt(lstat.size),
          `project/streams/${rel}`,
        );
        continue;
      }
      const archivePath = `project/streams/${rel}`;
      validateArchiveEntryPath(archivePath);
      out.push({
        archivePath,
        relPath: rel,
        filePath: full,
        bytes: BigInt(lstat.size),
        maxBytes: BigInt(lstat.size),
        mtimeMs: lstat.mtimeMs,
        mode: lstat.mode & 0o777,
      });
    }
  }

  await walk(streamsRoot, "");
  return out;
}

async function walkWorkspace(
  projectRoot: string,
  destPath: string | undefined,
  excludedPaths: ReadonlySet<string>,
  excludedOptional: ReadonlySet<string>,
  exclusions: Map<string, { count: number; bytes: bigint; reason: string; samples: string[] }>,
  issues: TransferIssue[],
  signal?: AbortSignal,
): Promise<CapturedFile[]> {
  const out: CapturedFile[] = [];
  const destResolved = destPath ? path.resolve(destPath) : null;

  const recordExcl = (cat: string, reason: string, bytes: bigint, sample: string) => {
    let rec = exclusions.get(cat);
    if (!rec) {
      rec = { count: 0, bytes: 0n, reason, samples: [] };
      exclusions.set(cat, rec);
    }
    rec.count++;
    rec.bytes += bytes;
    if (rec.samples.length < 16) rec.samples.push(sample);
  };

  async function walk(dir: string, relPrefix: string) {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      checkAbort(signal);
      const full = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (destResolved && path.resolve(full) === destResolved) {
        recordExcl("destination-file", "Export destination file is excluded to prevent self-inclusion.", 0n, rel);
        continue;
      }
      const lstat = await fs.promises.lstat(full);
      if (lstat.isSymbolicLink()) {
        recordExcl("symlinks", "Symbolic links and junctions are excluded from portable archives.", 0n, rel);
        continue;
      }
      if (lstat.isDirectory()) {
        if (EXCLUDED_WORKSPACE_DIRS.has(ent.name) || EXCLUDED_WORKSPACE_DIRS.has(ent.name.toLowerCase())) {
          recordExcl(
            ent.name === ".git" || ent.name === ".adept" ? "internal-metadata" : "caches-and-environments",
            ent.name === ".git"
              ? "Raw .git directory is excluded; use Git revisions metadata or verified Git bundle instead."
              : ent.name === ".adept"
                ? "Internal .adept directory is packaged via structured project/ and objects/ sections."
                : "Caches, build outputs, and local virtual environments are excluded.",
            0n,
            `${rel}/`,
          );
          continue;
        }
        if (excludedPaths.has(rel) || excludedOptional.has(`workspace:${rel}`)) {
          recordExcl("user-excluded", "Excluded by transfer plan.", 0n, `${rel}/`);
          continue;
        }
        await walk(full, rel);
        continue;
      }
      if (!lstat.isFile()) continue;

      // Check forbidden file patterns (databases, temp/host files, .env / key files).
      let matchedExcl: { category: string; reason: string } | undefined;
      for (const rule of EXCLUDED_FILE_PATTERNS) {
        if (rule.test(ent.name, rel)) {
          matchedExcl = rule;
          break;
        }
      }
      if (matchedExcl) {
        recordExcl(matchedExcl.category, matchedExcl.reason, BigInt(lstat.size), rel);
        continue;
      }
      if (
        excludedPaths.has(rel) ||
        excludedOptional.has(`workspace:${rel}`) ||
        excludedOptional.has(`workspace/${rel}`)
      ) {
        recordExcl("user-excluded", "Excluded by transfer plan.", BigInt(lstat.size), rel);
        continue;
      }

      const archivePath = `workspace/${rel}`;
      try {
        validateArchiveEntryPath(archivePath);
      } catch (err) {
        issues.push({
          code: "PATH_NOT_PORTABLE",
          severity: "error",
          blocking: true,
          subjectId: archivePath,
          message: `Workspace file path is not portable across OSes (${rel}): ${(err as Error).message}`,
        });
        continue;
      }

      out.push({
        archivePath,
        relPath: rel,
        filePath: full,
        bytes: BigInt(lstat.size),
        mtimeMs: lstat.mtimeMs,
        mode: lstat.mode & 0o777,
      });
    }
  }

  await walk(projectRoot, "");
  return out;
}

/**
 * Plans a consistent snapshot at sequence N without writing any archive bytes (Doc 51 §5.1).
 * Performs secret scanning, external dataset discovery, Git metadata inspection, and disk-space checks.
 */
export async function planExportSnapshot(
  project: Project,
  opts: PlanExportOptions = {},
): Promise<{ plan: TransferPlan; snapshot: CapturedSnapshot }> {
  checkAbort(opts.signal);
  project.assertHealthy();

  const normalizedOptions = transferOptionsSchema.parse({
    ...(opts.options ?? {}),
    ...(opts.format ? { format: opts.format } : {}),
  });

  const sequence = project.events.length;
  const projectEvents = project.events.slice(0, sequence);
  const maxEventSchema = projectEvents.reduce((m, e) => Math.max(m, e.schema ?? 2), 2);

  const projectJsonPath = path.join(project.dir, "project.json");
  const projectJsonHash = await hashFilePrefix(projectJsonPath, undefined, opts.signal);

  const segments = await captureEventSegments(project.dir, sequence, opts.signal);

  let threadsFile: CapturedSnapshot["threadsFile"] = null;
  const threadsPath = path.join(project.dir, "threads.json");
  if (
    normalizedOptions.includeThreads &&
    !normalizedOptions.excludedOptionalIds.includes("threads") &&
    fs.existsSync(threadsPath)
  ) {
    const lst = await fs.promises.lstat(threadsPath);
    if (!lst.isSymbolicLink() && lst.isFile()) {
      const th = await hashFilePrefix(threadsPath, undefined, opts.signal);
      threadsFile = { filePath: threadsPath, bytes: th.bytes, sha256: th.sha256 };
    }
  }

  const exclusionsMap = new Map<string, { count: number; bytes: bigint; reason: string; samples: string[] }>();
  const issues: TransferIssue[] = [];
  const excludedOptional = new Set(normalizedOptions.excludedOptionalIds);
  const excludedWorkspace = new Set(normalizedOptions.excludeWorkspacePaths);

  const streamFiles = normalizedOptions.includeStreams
    ? await walkStreams(project.dir, excludedOptional, exclusionsMap, opts.signal)
    : [];

  // Collect reachable CAS objects from project.reachableHashes().
  const reachable = project.reachableHashes();
  const casDigests: Array<{ digest: string; filePath: string; bytes: bigint }> = [];
  let casTotalBytes = 0n;
  for (const h of [...reachable].sort()) {
    checkAbort(opts.signal);
    const objPath = path.join(project.dir, "objects", "sha256", h.slice(0, 2), h);
    try {
      const lst = await fs.promises.lstat(objPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        issues.push({
          code: "CORRUPT_STORE",
          severity: "error",
          blocking: true,
          subjectId: `objects/sha256/${h.slice(0, 2)}/${h}`,
          message: `Reachable CAS object is missing or not a regular file: ${h.slice(0, 12)}`,
        });
        continue;
      }
      const b = BigInt(lst.size);
      casDigests.push({ digest: h, filePath: objPath, bytes: b });
      casTotalBytes += b;
    } catch {
      issues.push({
        code: "CORRUPT_STORE",
        severity: "error",
        blocking: true,
        subjectId: `objects/sha256/${h.slice(0, 2)}/${h}`,
        message: `Reachable CAS object is missing: ${h.slice(0, 12)}`,
      });
    }
  }

  // Legacy JSON 64 MiB limit check.
  if (normalizedOptions.format === "json" && casTotalBytes > 64n * 1024n * 1024n) {
    issues.push({
      code: "QUOTA_EXCEEDED",
      severity: "error",
      blocking: true,
      message: "Legacy JSON format is limited to 64 MiB of CAS objects; use .adept format instead.",
    });
  }

  // External datasets discovery and choice validation.
  const { items: externalDatasets, filePaths: externalFilePaths } = collectExternalDatasetStates(
    project,
    opts.resolveExternalDatasetFile,
    sequence,
    normalizedOptions.externalData,
  );
  let embeddedExternalFiles = 0;
  let embeddedExternalBytes = 0n;
  let externalLinks = 0;
  for (const ds of externalDatasets) {
    if (ds.selectedMode === "embed") {
      if (!ds.available) {
        issues.push({
          code: "EXTERNAL_DATA_UNAVAILABLE",
          severity: "error",
          blocking: true,
          subjectId: `${ds.datasetId}@${ds.revision}`,
          message: `Selected external dataset ${ds.datasetId}@${ds.revision} is unavailable locally or size changed.`,
        });
      } else {
        embeddedExternalFiles++;
        embeddedExternalBytes += BigInt(ds.bytes);
      }
      if (!ds.distributionAllowed) {
        issues.push({
          code: "EXTERNAL_DATA_RESTRICTED",
          severity: "warning",
          blocking: false,
          subjectId: `${ds.datasetId}@${ds.revision}`,
          message: `External dataset ${ds.datasetId}@${ds.revision} license (${ds.license}) indicates restricted redistribution.`,
        });
      }
    } else {
      externalLinks++;
    }
  }

  // Workspace inventory.
  const workspaceFiles = normalizedOptions.includeWorkspace
    ? await walkWorkspace(
        project.root,
        opts.destPath,
        excludedWorkspace,
        excludedOptional,
        exclusionsMap,
        issues,
        opts.signal,
      )
    : [];

  // Git state inspection.
  const gitRequestedMode = excludedOptional.has("git:bundle")
    ? normalizedOptions.git.mode === "bundle"
      ? "revisions"
      : normalizedOptions.git.mode
    : normalizedOptions.git.mode;
  const gitState = await inspectGitState(project.root, gitRequestedMode, normalizedOptions.git.refs, opts.signal);
  issues.push(...gitState.issues);

  // Active incomplete attempts at sequence N (never silently wait; mark snapshot state).
  const activeAttemptIds: string[] = [];
  for (const attemptId of project.jobs.keys()) {
    if (!project.results.has(attemptId) && !project.terminals.has(attemptId)) {
      activeAttemptIds.push(attemptId);
    }
  }
  if (activeAttemptIds.length > 0) {
    issues.push({
      code: "ACTIVE_ATTEMPT_SNAPSHOT",
      severity: "warning",
      blocking: false,
      message: `${activeAttemptIds.length} active attempt(s) in progress at sequence ${sequence}; captured as non-resumable snapshot state.`,
      details: { activeAttemptIds },
    });
  }

  // Skills summary (never transfers execution approval).
  const rawSkills = transferredSkills(projectEvents);
  const skills: ArchiveSkillSummary[] = rawSkills.map(s => ({
    sourceId: s.pin.sourceId,
    skillId: s.pin.skillId,
    version: s.pin.version,
    digest: s.pin.digest,
    distribution: s.distribution as "archived" | "bundled" | "reference",
    requires: [...s.requires],
  }));

  // Secret leak-control scan (Doc 51 §4.3).
  const secretFindings: SecretFinding[] = [];
  const pjScan = await scanFileForSecrets(projectJsonPath, "project/project.json", true, { signal: opts.signal });
  secretFindings.push(...pjScan.findings);
  for (const seg of segments) {
    const s = await scanFileForSecrets(seg.filePath, `project/events/${seg.name}`, true, {
      maxBytes: seg.maxBytes,
      signal: opts.signal,
    });
    secretFindings.push(...s.findings);
  }
  if (threadsFile) {
    const s = await scanFileForSecrets(threadsFile.filePath, "project/threads.json", false, {
      optionalComponentId: "threads",
      signal: opts.signal,
    });
    secretFindings.push(...s.findings);
  }
  for (const sf of streamFiles) {
    const s = await scanFileForSecrets(sf.filePath, sf.archivePath, false, {
      maxBytes: sf.maxBytes,
      optionalComponentId: `stream:${sf.relPath}`,
      signal: opts.signal,
    });
    sf.prefixSha256 = s.prefixSha256;
    sf.prefixShaBytes = s.bytesScanned;
    secretFindings.push(...s.findings);
  }
  for (const cas of casDigests) {
    const s = await scanFileForSecrets(cas.filePath, `objects/sha256/${cas.digest.slice(0, 2)}/${cas.digest}`, true, {
      signal: opts.signal,
    });
    secretFindings.push(...s.findings);
  }
  for (const wf of workspaceFiles) {
    const s = await scanFileForSecrets(wf.filePath, wf.archivePath, false, {
      optionalComponentId: `workspace:${wf.relPath}`,
      signal: opts.signal,
    });
    wf.prefixSha256 = s.prefixSha256;
    wf.prefixShaBytes = s.bytesScanned;
    secretFindings.push(...s.findings);
  }
  if (gitState.info.isRepo && gitState.info.selectedMode === "bundle" && gitState.info.refs.length > 0) {
    const gitSecrets = await scanGitReachableSecrets(project.root, gitState.info.refs, opts.signal);
    secretFindings.push(...gitSecrets);
  }
  const secretScanPassed = secretFindings.length === 0;
  if (!secretScanPassed) {
    issues.push(...secretFindingsToIssues(secretFindings));
  }

  // Always record standard non-portable exclusions for transparency.
  if (!exclusionsMap.has("trust-and-credentials")) {
    exclusionsMap.set("trust-and-credentials", {
      count: 0,
      bytes: 0n,
      reason:
        "Local execution trust (trust.json), credentials, keychain secrets, and active sessions are never exported.",
      samples: [],
    });
  }

  const exclusions: ArchiveExclusionSummary[] = [...exclusionsMap.entries()].map(([category, info]) => ({
    category,
    count: info.count,
    ...(info.bytes > 0n ? { bytes: info.bytes.toString() } : {}),
    reason: info.reason,
    ...(info.samples.length > 0 ? { samplePaths: info.samples } : {}),
  }));

  const workspaceBytes = workspaceFiles.reduce((acc, f) => acc + f.bytes, 0n);
  const streamBytes = streamFiles.reduce((acc, f) => acc + f.bytes, 0n);
  const segBytes = segments.reduce((acc, s) => acc + s.maxBytes, 0n);
  const totalUncompressedBytes =
    projectJsonHash.bytes +
    segBytes +
    (threadsFile?.bytes ?? 0n) +
    streamBytes +
    casTotalBytes +
    workspaceBytes +
    embeddedExternalBytes;
  const totalFiles =
    1 +
    segments.length +
    (threadsFile ? 1 : 0) +
    streamFiles.length +
    casDigests.length +
    workspaceFiles.length +
    embeddedExternalFiles +
    (gitState.info.isRepo && gitState.info.selectedMode !== "none" ? 1 : 0) +
    (gitState.info.isRepo && gitState.info.selectedMode === "bundle" ? 1 : 0);

  // Conservative estimate including ZIP overhead and temporary spill files.
  const estimatedArchiveBytes = totalUncompressedBytes + BigInt(totalFiles) * 256n + 65536n;
  const requiredDiskBytes = estimatedArchiveBytes * 2n + 16n * 1024n * 1024n;

  let freeDiskBytes: bigint | undefined;
  if (opts.destPath) {
    try {
      const checkDir = path.dirname(path.resolve(opts.destPath));
      const existingDir = fs.existsSync(checkDir) ? checkDir : path.dirname(checkDir);
      const statfs = await fs.promises.statfs(existingDir);
      freeDiskBytes = BigInt(statfs.bavail) * BigInt(statfs.bsize);
      if (freeDiskBytes < requiredDiskBytes) {
        issues.push({
          code: "DISK_SPACE_LOW",
          severity: "error",
          blocking: true,
          message: `Insufficient free disk space on destination volume (available: ${freeDiskBytes}, required with temp space: ${requiredDiskBytes}).`,
        });
      }
    } catch {
      // Destination volume free space could not be queried.
    }
  }

  const policyDigest = digest(
    canonical({
      format: normalizedOptions.format,
      externalData: externalDatasets.map(d => ({
        datasetId: d.datasetId,
        revision: d.revision,
        digest: d.digest,
        mode: d.selectedMode,
      })),
      git: { mode: gitState.info.selectedMode, refs: gitState.info.refs },
      includeWorkspace: normalizedOptions.includeWorkspace,
      excludeWorkspacePaths: [...excludedWorkspace].sort(),
      includeStreams: normalizedOptions.includeStreams,
      includeThreads: normalizedOptions.includeThreads,
      excludedOptionalIds: [...excludedOptional].sort(),
    }),
  );

  const inventoryDigest = digest(
    canonical({
      projectId: project.projectId,
      sequence,
      projectJsonSha: projectJsonHash.sha256,
      segments: segments.map(s => [s.name, s.maxBytes.toString(), s.prefixSha256]),
      threadsSha: threadsFile?.sha256 ?? null,
      streams: streamFiles.map(s => [s.archivePath, s.bytes.toString()]),
      cas: casDigests.map(c => c.digest),
      workspace: workspaceFiles.map(w => [w.archivePath, w.bytes.toString(), Math.trunc(w.mtimeMs)]),
    }),
  );

  const planId = randomUUID();
  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + PLAN_TTL_MS).toISOString();
  const planDigest = digest(
    canonical({
      direction: "export",
      format: normalizedOptions.format,
      projectId: project.projectId,
      sequence,
      policyDigest,
      inventoryDigest,
    }),
  );

  const canProceed = !issues.some(i => i.blocking);

  const plan: TransferPlan = {
    planId,
    direction: "export",
    format: normalizedOptions.format,
    projectId: project.projectId,
    sequence,
    planDigest,
    policyDigest,
    inventoryDigest,
    createdAt,
    expiresAt,
    unverified: false,
    ...(opts.handleId ? { handleId: opts.handleId } : {}),
    ...(opts.destHandleId ? { destHandleId: opts.destHandleId } : {}),
    ...(opts.destPath ? { displayName: path.basename(opts.destPath) } : {}),
    ...(freeDiskBytes !== undefined ? { freeDiskBytes: freeDiskBytes.toString() } : {}),
    requiredDiskBytes: requiredDiskBytes.toString(),
    composition: {
      eventSegments: segments.length,
      eventCount: sequence,
      casObjects: casDigests.length,
      casBytes: casTotalBytes.toString(),
      workspaceFiles: workspaceFiles.length,
      workspaceBytes: workspaceBytes.toString(),
      streamFiles: streamFiles.length,
      streamBytes: streamBytes.toString(),
      hasThreads: Boolean(threadsFile),
      externalLinks,
      embeddedExternalFiles,
      embeddedExternalBytes: embeddedExternalBytes.toString(),
      gitMode: gitState.info.selectedMode,
      totalFiles,
      totalUncompressedBytes: totalUncompressedBytes.toString(),
      estimatedArchiveBytes: estimatedArchiveBytes.toString(),
    },
    externalDatasets,
    git: gitState.info,
    exclusions,
    issues,
    canProceed,
  };

  const snapshot: CapturedSnapshot = {
    projectId: project.projectId,
    projectRoot: project.root,
    projectDir: project.dir,
    sequence,
    maxEventSchema,
    projectJson: { filePath: projectJsonPath, bytes: projectJsonHash.bytes, sha256: projectJsonHash.sha256 },
    segments,
    threadsFile,
    streamFiles,
    casDigests,
    workspaceFiles,
    externalDatasets,
    externalFilePaths,
    git: gitState.info,
    skills,
    activeAttemptIds,
    exclusions,
    issues,
    options: normalizedOptions,
    policyDigest,
    inventoryDigest,
    planDigest,
    secretScanPassed,
  };

  return { plan, snapshot };
}

async function verifySnapshotPrefixInvariance(project: Project, snapshot: CapturedSnapshot, signal?: AbortSignal) {
  if (project.events.length < snapshot.sequence) {
    throw new ServiceError("SNAPSHOT_CHANGED", "Project journal shrunk during export; create a new transfer plan.");
  }
  const pj = await hashFilePrefix(snapshot.projectJson.filePath, undefined, signal);
  if (pj.sha256 !== snapshot.projectJson.sha256) {
    throw new ServiceError("SNAPSHOT_CHANGED", "project.json changed during export; create a new transfer plan.");
  }
  for (const seg of snapshot.segments) {
    const st = await fs.promises.lstat(seg.filePath).catch(() => null);
    if (!st || !st.isFile() || BigInt(st.size) < seg.maxBytes) {
      throw new ServiceError("SNAPSHOT_CHANGED", `Journal segment ${seg.name} truncated or removed during export.`);
    }
    const prefix = await hashFilePrefix(seg.filePath, seg.maxBytes, signal);
    if (prefix.sha256 !== seg.prefixSha256) {
      throw new ServiceError("SNAPSHOT_CHANGED", `Journal segment ${seg.name} prefix modified during export.`);
    }
  }
  if (snapshot.threadsFile) {
    const th = await hashFilePrefix(snapshot.threadsFile.filePath, undefined, signal).catch(() => null);
    if (!th || th.sha256 !== snapshot.threadsFile.sha256) {
      throw new ServiceError("SNAPSHOT_CHANGED", "threads.json changed during export; create a new transfer plan.");
    }
  }
  for (const sf of snapshot.streamFiles) {
    const bound = sf.maxBytes ?? sf.bytes;
    const st = await fs.promises.lstat(sf.filePath).catch(() => null);
    if (!st || !st.isFile() || BigInt(st.size) < bound) {
      throw new ServiceError(
        "SNAPSHOT_CHANGED",
        `Stream file truncated or removed during export (${sf.relPath}); create a new transfer plan.`,
      );
    }
    if (sf.prefixSha256 !== undefined && sf.prefixShaBytes !== undefined) {
      const prefix = await hashFilePrefix(sf.filePath, sf.prefixShaBytes, signal).catch(() => null);
      if (!prefix || prefix.bytes !== sf.prefixShaBytes || prefix.sha256 !== sf.prefixSha256) {
        throw new ServiceError(
          "SNAPSHOT_CHANGED",
          `Stream file prefix changed during export (${sf.relPath}); create a new transfer plan.`,
        );
      }
    }
  }
  for (const wf of snapshot.workspaceFiles) {
    const st = await fs.promises.lstat(wf.filePath).catch(() => null);
    if (!st || !st.isFile() || BigInt(st.size) !== wf.bytes) {
      throw new ServiceError(
        "SNAPSHOT_CHANGED",
        `Workspace file changed during export (${wf.relPath}); create a new transfer plan.`,
      );
    }
    if (wf.prefixSha256 !== undefined && wf.prefixShaBytes !== undefined) {
      const prefix = await hashFilePrefix(wf.filePath, wf.prefixShaBytes, signal).catch(() => null);
      if (!prefix || prefix.bytes !== wf.prefixShaBytes || prefix.sha256 !== wf.prefixSha256) {
        throw new ServiceError(
          "SNAPSHOT_CHANGED",
          `Workspace file content changed during export (${wf.relPath}); create a new transfer plan.`,
        );
      }
    }
  }
}

function makeProgress(
  operationId: string,
  planId: string,
  direction: "export" | "import",
  format: TransferFormat,
  projectId: string,
  phase: TransferPhase,
  bytesProcessed: bigint,
  bytesTotal: bigint,
  filesProcessed: number,
  filesTotal: number,
  startedAt: string,
  currentLabel?: string,
): TransferProgress {
  const state =
    phase === "completed"
      ? "completed"
      : phase === "cancelled"
        ? "cancelled"
        : phase === "failed"
          ? "failed"
          : "running";
  const now = new Date().toISOString();
  return {
    operationId,
    planId,
    direction,
    format,
    projectId,
    state,
    phase,
    bytesProcessed: bytesProcessed.toString(),
    bytesTotal: bytesTotal.toString(),
    filesProcessed,
    filesTotal,
    ...(currentLabel ? { currentLabel } : {}),
    startedAt,
    updatedAt: now,
    ...(state === "completed" || state === "cancelled" || state === "failed" ? { completedAt: now } : {}),
    hasReport: state === "completed",
  };
}

async function publishFileNoOverwrite(tempPath: string, destPath: string) {
  try {
    await fs.promises.link(tempPath, destPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      throw new ServiceError("INVALID_REQUEST", `Archive destination already exists: ${path.basename(destPath)}`, {
        fileProblem: "exists",
        file: path.basename(destPath),
      });
    }
    try {
      await fs.promises.copyFile(tempPath, destPath, fs.constants.COPYFILE_EXCL);
    } catch (copyErr) {
      if ((copyErr as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ServiceError("INVALID_REQUEST", `Archive destination already exists: ${path.basename(destPath)}`, {
          fileProblem: "exists",
          file: path.basename(destPath),
        });
      }
      throw copyErr;
    }
  }
  await fs.promises.rm(tempPath, { force: true });
  syncDir(path.dirname(destPath));
}

/**
 * Executes a planned consistent snapshot export to `.adept` (streaming ZIP64), portable directory,
 * or legacy JSON schema 2. Verifies prefix invariance (`SNAPSHOT_CHANGED`), verifies the written
 * archive before atomic publication, and preserves any existing file on failure.
 */
export async function exportArchive(
  project: Project,
  destPath: string,
  opts: ExportArchiveOptions = {},
): Promise<RestoreReport> {
  checkAbort(opts.signal);
  const resolvedDest = path.resolve(destPath);
  if (fs.existsSync(resolvedDest)) {
    throw new ServiceError("INVALID_REQUEST", `Export destination already exists: ${path.basename(resolvedDest)}`, {
      fileProblem: "exists",
      file: path.basename(resolvedDest),
    });
  }
  const resolvedRoot = path.resolve(project.root);
  if (resolvedDest === resolvedRoot || isInside(resolvedDest, resolvedRoot)) {
    throw new ServiceError("INVALID_REQUEST", "Export destination cannot contain the project root");
  }

  let plan = opts.plan;
  let snapshot = opts.snapshot;
  if (!plan || !snapshot) {
    const planned = await planExportSnapshot(project, {
      options: opts.options,
      destPath: resolvedDest,
      resolveExternalDatasetFile: opts.resolveExternalDatasetFile,
      producerVersion: opts.producerVersion,
      signal: opts.signal,
    });
    plan = planned.plan;
    snapshot = planned.snapshot;
  }

  if (!plan.canProceed) {
    const blocking = plan.issues.find(i => i.blocking);
    const code =
      blocking?.code === "CORRUPT_STORE"
        ? "CORRUPT_STORE"
        : blocking?.code === "EXTERNAL_DATA_UNAVAILABLE"
          ? "EXTERNAL_DATA_MISSING"
          : blocking?.code === "QUOTA_EXCEEDED" || blocking?.code === "DISK_SPACE_LOW"
            ? "RESOURCE_LIMIT_EXCEEDED"
            : "CONFIG_CONFLICT";
    throw new ServiceError(code, blocking?.message ?? "Transfer plan has blocking issues", {
      issues: plan.issues.filter(i => i.blocking),
    });
  }

  const operationId = opts.operationId ?? randomUUID();
  const startedAt = new Date().toISOString();
  const bytesTotal = BigInt(plan.composition.totalUncompressedBytes);
  const filesTotal = plan.composition.totalFiles;
  let bytesProcessed = 0n;
  let filesProcessed = 0;

  const emitProgress = (phase: TransferPhase, label?: string) => {
    opts.onProgress?.(
      makeProgress(
        operationId,
        plan.planId,
        "export",
        snapshot.options.format,
        snapshot.projectId,
        phase,
        bytesProcessed,
        bytesTotal,
        filesProcessed,
        filesTotal,
        startedAt,
        label,
      ),
    );
  };

  // Legacy JSON schema 2 export (explicit opt-in).
  if (snapshot.options.format === "json") {
    emitProgress("writing", path.basename(resolvedDest));
    project.archive(resolvedDest);
    const { sha256, bytes } = await computeFileSha256(resolvedDest, opts.signal);
    emitProgress("completed");
    return {
      operationId,
      direction: "export",
      format: "json",
      projectId: snapshot.projectId,
      sequence: snapshot.sequence,
      archiveSha256: sha256,
      archiveBytes: bytes.toString(),
      readOnly: false,
      trusted: false,
      restored: [
        {
          kind: "journal",
          id: snapshot.projectId,
          label: `Legacy JSON schema 2 (${snapshot.sequence} events, ${snapshot.casDigests.length} CAS objects)`,
          status: "restored",
        },
      ],
      needsReconnect: [],
      excluded: snapshot.exclusions.map(ex => ({
        kind: ex.category,
        id: ex.category,
        label: ex.reason,
        status: "excluded" as const,
      })),
      missingExternalDatasets: [],
      skillsRequiringApproval: snapshot.skills,
      leanReverifyRequired: false,
      gitBundleAvailable: false,
      objectsVerified: snapshot.casDigests.length,
      entriesVerified: snapshot.casDigests.length,
      issues: snapshot.issues,
      destinationDisplay: path.basename(resolvedDest),
      completedAt: new Date().toISOString(),
    };
  }

  // Portable directory snapshot export.
  if (snapshot.options.format === "directory") {
    return exportDirectorySnapshot(project, resolvedDest, plan, snapshot, operationId, startedAt, opts, emitProgress);
  }

  // Streaming `.adept` v1 ZIP64 export.
  const pinnedDigests = new Set<string>(snapshot.casDigests.map(c => c.digest));
  opts.onPinDigests?.(pinnedDigests);

  const destDir = path.dirname(resolvedDest);
  await fs.promises.mkdir(destDir, { recursive: true });
  const workDir = await fs.promises.mkdtemp(path.join(destDir, ".adept-export-"));
  const stagingZipPath = path.join(workDir, "archive.adept.tmp");
  const invTmpPath = path.join(workDir, "inventory.ndjson.tmp");
  const sumTmpPath = path.join(workDir, "checksums.sha256.tmp");

  let writer: Zip64Writer | null = null;
  let invFh: fs.promises.FileHandle | null = null;
  let sumFh: fs.promises.FileHandle | null = null;

  try {
    emitProgress("snapshotting");
    writer = await Zip64Writer.create(stagingZipPath, { tempDir: workDir, signal: opts.signal, overwrite: true });
    invFh = await fs.promises.open(invTmpPath, "wx", 0o600);
    sumFh = await fs.promises.open(sumTmpPath, "wx", 0o600);

    const recordChecksum = async (sha256: string, archivePath: string) => {
      await sumFh!.writeFile(formatChecksumLine(sha256, archivePath), "utf8");
    };
    const recordInventory = async (entry: TransferEntry) => {
      await invFh!.writeFile(JSON.stringify(entry) + "\n", "utf8");
    };

    // 1. Entry 0: uncompressed `mimetype` with exact MIME string.
    const mimeRes = await writer.addBuffer("mimetype", Buffer.from(PROJECT_ARCHIVE_MIMETYPE, "utf8"), {
      method: ZIP_METHOD_STORE,
    });
    await recordChecksum(mimeRes.sha256, "mimetype");

    emitProgress("writing", "project/project.json");
    const pjRes = await writer.addFile("project/project.json", snapshot.projectJson.filePath, {
      method: ZIP_METHOD_DEFLATE,
      expectedSha256: snapshot.projectJson.sha256,
    });
    bytesProcessed += pjRes.uncompressedSize;
    filesProcessed++;
    await recordChecksum(pjRes.sha256, "project/project.json");
    await recordInventory({
      kind: "project-meta",
      path: "project/project.json",
      bytes: pjRes.uncompressedSize.toString(),
      sha256: pjRes.sha256,
      role: "project-identity",
      storage: "deflate",
    });

    // 2. Event segments clipped strictly at sequence N.
    for (const seg of snapshot.segments) {
      checkAbort(opts.signal);
      const archivePath = `project/events/${seg.name}`;
      emitProgress("writing", archivePath);
      const res = await writer.addFile(archivePath, seg.filePath, {
        method: ZIP_METHOD_DEFLATE,
        maxBytes: seg.maxBytes,
        expectedSha256: seg.prefixSha256,
        onProgress: delta => {
          bytesProcessed += BigInt(delta);
        },
      });
      filesProcessed++;
      await recordChecksum(res.sha256, archivePath);
      await recordInventory({
        kind: "event-segment",
        path: archivePath,
        bytes: res.uncompressedSize.toString(),
        sha256: res.sha256,
        role: "journal-segment",
        revision: String(seg.eventCount),
        storage: "deflate",
      });
    }

    // 3. Threads (if present and included).
    if (snapshot.threadsFile) {
      emitProgress("writing", "project/threads.json");
      const res = await writer.addFile("project/threads.json", snapshot.threadsFile.filePath, {
        method: ZIP_METHOD_DEFLATE,
        expectedSha256: snapshot.threadsFile.sha256,
      });
      bytesProcessed += res.uncompressedSize;
      filesProcessed++;
      await recordChecksum(res.sha256, "project/threads.json");
      await recordInventory({
        kind: "threads",
        path: "project/threads.json",
        bytes: res.uncompressedSize.toString(),
        sha256: res.sha256,
        role: "research-threads",
        storage: "deflate",
      });
    }

    // 4. Saved streams.
    for (const sf of snapshot.streamFiles) {
      checkAbort(opts.signal);
      emitProgress("writing", sf.archivePath);
      const streamBound = sf.maxBytes ?? sf.bytes;
      const expectStreamSha =
        sf.prefixSha256 !== undefined && sf.prefixShaBytes === streamBound ? sf.prefixSha256 : undefined;
      let res;
      try {
        res = await writer.addFile(sf.archivePath, sf.filePath, {
          maxBytes: sf.maxBytes,
          unixMode: sf.mode,
          expectedSha256: expectStreamSha,
          onProgress: delta => {
            bytesProcessed += BigInt(delta);
          },
        });
      } catch (err) {
        if (expectStreamSha && err instanceof ServiceError && err.failure.code === "CORRUPT_STORE") {
          throw new ServiceError("SNAPSHOT_CHANGED", `Stream file changed during export (${sf.relPath})`);
        }
        throw err;
      }
      filesProcessed++;
      await recordChecksum(res.sha256, sf.archivePath);
      await recordInventory({
        kind: "stream",
        path: sf.archivePath,
        bytes: res.uncompressedSize.toString(),
        sha256: res.sha256,
        role: "harness-stream",
        storage: res.method === ZIP_METHOD_STORE ? "store" : "deflate",
      });
    }

    // 5. Reachable CAS objects (single-pass SHA-256 verification & deduplication).
    const writtenCasDigests = new Set<string>();
    for (const cas of snapshot.casDigests) {
      checkAbort(opts.signal);
      const archivePath = `objects/sha256/${cas.digest.slice(0, 2)}/${cas.digest}`;
      emitProgress("writing", archivePath);
      const res = await writer.addFile(archivePath, cas.filePath, {
        expectedSha256: cas.digest,
        onProgress: delta => {
          bytesProcessed += BigInt(delta);
        },
      });
      filesProcessed++;
      writtenCasDigests.add(cas.digest);
      await recordChecksum(res.sha256, archivePath);
      await recordInventory({
        kind: "cas-object",
        path: archivePath,
        bytes: res.uncompressedSize.toString(),
        sha256: res.sha256,
        role: "cas-content",
        storage: res.method === ZIP_METHOD_STORE ? "store" : "deflate",
      });
    }

    // 6. External datasets: link-only metadata OR opt-in verified deduplicated embedded copies (Doc 51 §4.1).
    let embeddedCount = 0;
    let linkedCount = 0;
    for (const ds of snapshot.externalDatasets) {
      checkAbort(opts.signal);
      if (ds.selectedMode === "embed") {
        const casPath = `objects/sha256/${ds.digest.slice(0, 2)}/${ds.digest}`;
        if (!writtenCasDigests.has(ds.digest)) {
          const srcPath = snapshot.externalFilePaths.get(ds.digest);
          if (!srcPath || !fs.existsSync(srcPath)) {
            throw new ServiceError(
              "EXTERNAL_DATA_MISSING",
              `External dataset ${ds.datasetId}@${ds.revision} disappeared before export; review transfer plan.`,
            );
          }
          emitProgress("writing", `external:${ds.datasetId}@${ds.revision}`);
          const res = await writer.addFile(casPath, srcPath, {
            expectedSha256: ds.digest,
            onProgress: delta => {
              bytesProcessed += BigInt(delta);
            },
          });
          if (res.uncompressedSize.toString() !== ds.bytes) {
            throw new ServiceError(
              "SNAPSHOT_CHANGED",
              `External dataset ${ds.datasetId}@${ds.revision} size changed during export.`,
            );
          }
          filesProcessed++;
          writtenCasDigests.add(ds.digest);
          await recordChecksum(res.sha256, casPath);
          await recordInventory({
            kind: "cas-object",
            path: casPath,
            bytes: res.uncompressedSize.toString(),
            sha256: res.sha256,
            role: "external-dataset-cas",
            storage: res.method === ZIP_METHOD_STORE ? "store" : "deflate",
          });
        }
        embeddedCount++;
        await recordInventory({
          kind: "external-data-embedded",
          path: `external/${ds.datasetId}/rev-${ds.revision}`,
          bytes: ds.bytes,
          sha256: ds.digest,
          role: "external-dataset",
          revision: String(ds.revision),
          storage: "cas-dedup",
          casPath,
          datasetId: ds.datasetId,
          datasetRevision: ds.revision,
          label: ds.label,
          license: ds.license,
        });
      } else {
        linkedCount++;
        await recordInventory({
          kind: "external-data-link",
          path: `external/${ds.datasetId}/rev-${ds.revision}`,
          bytes: ds.bytes,
          sha256: ds.digest,
          role: "external-dataset",
          revision: String(ds.revision),
          storage: "external-link",
          datasetId: ds.datasetId,
          datasetRevision: ds.revision,
          label: ds.label,
          license: ds.license,
        });
      }
    }

    // 7. Workspace files.
    for (const wf of snapshot.workspaceFiles) {
      checkAbort(opts.signal);
      emitProgress("writing", wf.archivePath);
      const expectWsSha = wf.prefixSha256 !== undefined && wf.prefixShaBytes === wf.bytes ? wf.prefixSha256 : undefined;
      let res;
      try {
        res = await writer.addFile(wf.archivePath, wf.filePath, {
          unixMode: wf.mode,
          expectedSha256: expectWsSha,
          onProgress: delta => {
            bytesProcessed += BigInt(delta);
          },
        });
      } catch (err) {
        if (expectWsSha && err instanceof ServiceError && err.failure.code === "CORRUPT_STORE") {
          throw new ServiceError("SNAPSHOT_CHANGED", `Workspace file changed during export (${wf.relPath})`);
        }
        throw err;
      }
      filesProcessed++;
      await recordChecksum(res.sha256, wf.archivePath);
      await recordInventory({
        kind: "workspace-file",
        path: wf.archivePath,
        bytes: res.uncompressedSize.toString(),
        sha256: res.sha256,
        role: "workspace",
        storage: res.method === ZIP_METHOD_STORE ? "store" : "deflate",
        mode: wf.mode,
      });
    }

    // 8. Optional Git revisions metadata and verified Git bundle.
    let gitBundleIncluded = false;
    if (snapshot.git.isRepo && snapshot.git.selectedMode !== "none") {
      const gitState = await inspectGitState(
        snapshot.projectRoot,
        snapshot.git.selectedMode,
        snapshot.git.refs,
        opts.signal,
      );
      if (gitState.revisionsPayload) {
        emitProgress("writing", "git/revisions.json");
        const revBytes = Buffer.from(JSON.stringify(gitState.revisionsPayload, null, 2) + "\n", "utf8");
        const res = await writer.addBuffer("git/revisions.json", revBytes, { method: ZIP_METHOD_DEFLATE });
        bytesProcessed += res.uncompressedSize;
        filesProcessed++;
        await recordChecksum(res.sha256, "git/revisions.json");
        await recordInventory({
          kind: "git-revisions",
          path: "git/revisions.json",
          bytes: res.uncompressedSize.toString(),
          sha256: res.sha256,
          role: "git-metadata",
          storage: "deflate",
        });
      }
      if (snapshot.git.selectedMode === "bundle" && snapshot.git.refs.length > 0) {
        emitProgress("bundling-git", "git/project.bundle");
        const bundleTmp = path.join(workDir, "project.bundle");
        await createAndVerifyGitBundle(snapshot.projectRoot, snapshot.git.refs, bundleTmp, opts.signal);
        const res = await writer.addFile("git/project.bundle", bundleTmp, { method: ZIP_METHOD_STORE });
        bytesProcessed += res.uncompressedSize;
        filesProcessed++;
        gitBundleIncluded = true;
        await recordChecksum(res.sha256, "git/project.bundle");
        await recordInventory({
          kind: "git-bundle",
          path: "git/project.bundle",
          bytes: res.uncompressedSize.toString(),
          sha256: res.sha256,
          role: "git-history-bundle",
          storage: "store",
        });
      }
    }

    // 9. Verify prefix invariance BEFORE writing final manifest & publishing!
    emitProgress("verifying", "snapshot-consistency");
    await verifySnapshotPrefixInvariance(project, snapshot, opts.signal);

    // 10. Finalize `inventory.ndjson` and write into ZIP.
    await invFh.sync();
    await invFh.close();
    invFh = null;
    const invRes = await writer.addFile("inventory.ndjson", invTmpPath, { method: ZIP_METHOD_DEFLATE });
    await recordChecksum(invRes.sha256, "inventory.ndjson");

    // 11. Build `manifest.json` and `README.md`.
    const requiredFeatures: string[] = ["zip64", "cas-sha256"];
    if (snapshot.workspaceFiles.length > 0) requiredFeatures.push("workspace-snapshot");
    if (linkedCount > 0 || embeddedCount > 0) requiredFeatures.push("external-links");
    if (snapshot.streamFiles.length > 0) requiredFeatures.push("streams");
    if (snapshot.git.isRepo && snapshot.git.selectedMode !== "none") requiredFeatures.push("git-revisions");
    if (gitBundleIncluded) requiredFeatures.push("git-bundle");

    const externalDataMode =
      embeddedCount > 0 && linkedCount > 0 ? "mixed" : embeddedCount > 0 ? "embedded" : "links-only";

    // Compute exact entry count & uncompressed payload bytes before README/manifest/checksums.
    const manifest: ProjectArchiveManifestV1 = {
      format: PROJECT_ARCHIVE_FORMAT,
      version: PROJECT_ARCHIVE_VERSION,
      minReaderVersion: PROJECT_ARCHIVE_VERSION,
      requiredFeatures,
      projectId: snapshot.projectId,
      sequence: snapshot.sequence,
      schemaVersions: {
        project: 2,
        maxEventSchema: snapshot.maxEventSchema,
        ...(snapshot.threadsFile ? { threads: 1 } : {}),
        resultManifest: 2,
      },
      createdAt: new Date().toISOString(),
      producer: {
        name: "adept-science",
        version: opts.producerVersion ?? "0.0.1",
        platform: `${process.platform}-${process.arch}`,
      },
      inventorySha256: invRes.sha256,
      entryCount: Number(filesProcessed),
      uncompressedBytes: bytesProcessed.toString(),
      policy: {
        externalDataMode,
        embeddedExternalCount: embeddedCount,
        linkedExternalCount: linkedCount,
        gitMode: snapshot.git.selectedMode,
        workspaceIncluded: snapshot.options.includeWorkspace,
        streamsIncluded: snapshot.options.includeStreams,
        trustTransferred: false,
        defaultPermissionMode: "supervised",
        secretScanPassed: snapshot.secretScanPassed,
        secretScanVersion: SECRET_SCAN_VERSION,
      },
      exclusions: snapshot.exclusions,
      ...(snapshot.git.isRepo
        ? {
            git: {
              present: true,
              head: snapshot.git.head,
              branch: snapshot.git.branch,
              dirty: snapshot.git.dirty,
              worktreeCount: snapshot.git.worktreeCount,
              hasLfs: snapshot.git.hasLfs,
              hasSubmodules: snapshot.git.hasSubmodules,
              bundleIncluded: gitBundleIncluded,
              ...(gitBundleIncluded ? { bundleRefs: snapshot.git.refs } : {}),
            },
          }
        : {}),
      ...(snapshot.skills.length > 0 ? { skills: snapshot.skills } : {}),
      ...(snapshot.activeAttemptIds.length > 0 ? { activeAttemptIds: snapshot.activeAttemptIds } : {}),
    };

    const readmeBytes = Buffer.from(buildArchiveReadme(manifest), "utf8");
    const readmeRes = await writer.addBuffer("README.md", readmeBytes, { method: ZIP_METHOD_DEFLATE });
    await recordChecksum(readmeRes.sha256, "README.md");

    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
    if (manifestBytes.length > PROJECT_ARCHIVE_MAX_MANIFEST_BYTES) {
      throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", "Generated manifest.json exceeds 1 MiB limit");
    }
    const manRes = await writer.addBuffer("manifest.json", manifestBytes, { method: ZIP_METHOD_DEFLATE });
    await recordChecksum(manRes.sha256, "manifest.json");

    // 12. Write `checksums.sha256` last (covers all physical entries except itself).
    await sumFh.sync();
    await sumFh.close();
    sumFh = null;
    await writer.addFile("checksums.sha256", sumTmpPath, { method: ZIP_METHOD_DEFLATE });

    const finalized = await writer.finalize();
    writer = null;

    // 13. Reopen written temp archive, run preflight check & compute archive SHA-256 BEFORE publishing (Doc 51 §5.2).
    emitProgress("verifying", "archive-preflight");
    const reader = await Zip64Reader.open(stagingZipPath, { signal: opts.signal });
    try {
      const pf = await reader.preflight({ signal: opts.signal });
      if (!pf.mimetypeFirst || pf.mimetypeMethod !== ZIP_METHOD_STORE) {
        throw new ServiceError("CORRUPT_STORE", "Written archive failed mimetype position check");
      }
      if (!pf.controlEntries.has("manifest.json") || !pf.controlEntries.has("checksums.sha256")) {
        throw new ServiceError("CORRUPT_STORE", "Written archive missing required control files");
      }
    } finally {
      await reader.close();
    }
    const { sha256: archiveSha256 } = await computeFileSha256(stagingZipPath, opts.signal);

    // 14. Atomically publish without overwriting any existing export file.
    emitProgress("publishing", path.basename(resolvedDest));
    await publishFileNoOverwrite(stagingZipPath, resolvedDest);

    emitProgress("completed");

    const restoredItems: RestoreCategoryItem[] = [
      {
        kind: "journal",
        id: snapshot.projectId,
        label: `Journal (${snapshot.sequence} events, ${snapshot.segments.length} segment(s))`,
        status: "restored",
      },
      {
        kind: "cas",
        id: "objects",
        label: `${writtenCasDigests.size} verified CAS object(s)`,
        status: "restored",
        bytes: plan.composition.casBytes,
      },
    ];
    if (snapshot.workspaceFiles.length > 0) {
      restoredItems.push({
        kind: "workspace",
        id: "workspace",
        label: `${snapshot.workspaceFiles.length} workspace file(s)`,
        status: "restored",
        bytes: plan.composition.workspaceBytes,
      });
    }
    if (gitBundleIncluded) {
      restoredItems.push({
        kind: "git",
        id: "git/project.bundle",
        label: `Verified Git bundle (${snapshot.git.refs.length} ref(s))`,
        status: "restored",
      });
    }

    const needsReconnect: RestoreCategoryItem[] = snapshot.externalDatasets
      .filter(d => d.selectedMode === "link")
      .map(d => ({
        kind: "external-dataset",
        id: `${d.datasetId}@${d.revision}`,
        label: d.label,
        status: "needs-reconnect" as const,
        reason: "Exported as portable link; recipient must rebind matching file locally.",
        digest: d.digest,
        bytes: d.bytes,
        affectedResultIds: d.affectedResultIds,
      }));

    return {
      operationId,
      direction: "export",
      format: "adept",
      projectId: snapshot.projectId,
      sequence: snapshot.sequence,
      archiveSha256,
      archiveBytes: finalized.archiveBytes.toString(),
      readOnly: false,
      trusted: false,
      restored: restoredItems,
      needsReconnect,
      excluded: snapshot.exclusions.map(ex => ({
        kind: ex.category,
        id: ex.category,
        label: ex.reason,
        status: "excluded" as const,
        ...(ex.bytes ? { bytes: ex.bytes } : {}),
      })),
      missingExternalDatasets: snapshot.externalDatasets
        .filter(d => d.selectedMode === "link")
        .map(d => ({
          datasetId: d.datasetId,
          revision: d.revision,
          digest: d.digest,
          bytes: d.bytes,
          label: d.label,
          affectedResultIds: d.affectedResultIds,
        })),
      skillsRequiringApproval: snapshot.skills,
      leanReverifyRequired: project.events.slice(0, snapshot.sequence).some(e => e.type === "LeanFileChecked"),
      gitBundleAvailable: gitBundleIncluded,
      objectsVerified: writtenCasDigests.size,
      entriesVerified: Number(finalized.entryCount),
      issues: snapshot.issues,
      destinationDisplay: path.basename(resolvedDest),
      completedAt: new Date().toISOString(),
    };
  } catch (err) {
    await writer?.abort().catch(() => {});
    throw err;
  } finally {
    await invFh?.close().catch(() => {});
    await sumFh?.close().catch(() => {});
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
    opts.onUnpinDigests?.(pinnedDigests);
  }
}

async function copyFileBounded(src: string, dest: string, maxBytes?: bigint, signal?: AbortSignal): Promise<string> {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  const inFh = await fs.promises.open(src, "r");
  const outFh = await fs.promises.open(dest, "wx", 0o600);
  const buf = Buffer.allocUnsafe(ZIP_CHUNK_SIZE);
  const sha = createHash("sha256");
  try {
    const stat = await inFh.stat();
    const limit = maxBytes !== undefined && maxBytes < BigInt(stat.size) ? maxBytes : BigInt(stat.size);
    let remaining = limit;
    let pos = 0n;
    while (remaining > 0n) {
      checkAbort(signal);
      const want = Number(remaining < BigInt(buf.length) ? remaining : BigInt(buf.length));
      const { bytesRead } = await inFh.read(buf, 0, want, Number(pos));
      if (bytesRead === 0) break;
      sha.update(buf.subarray(0, bytesRead));
      let off = 0;
      while (off < bytesRead) {
        const w = await outFh.write(buf, off, bytesRead - off, null);
        if (w.bytesWritten <= 0) throw new Error("Short write");
        off += w.bytesWritten;
      }
      pos += BigInt(bytesRead);
      remaining -= BigInt(bytesRead);
    }
    await outFh.sync();
    return sha.digest("hex");
  } finally {
    await outFh.close();
    await inFh.close();
  }
}

async function exportDirectorySnapshot(
  project: Project,
  destDir: string,
  plan: TransferPlan,
  snapshot: CapturedSnapshot,
  operationId: string,
  startedAt: string,
  opts: ExportArchiveOptions,
  emitProgress: (phase: TransferPhase, label?: string) => void,
): Promise<RestoreReport> {
  const pinnedDigests = new Set<string>(snapshot.casDigests.map(c => c.digest));
  opts.onPinDigests?.(pinnedDigests);
  const staging = await fs.promises.mkdtemp(path.join(path.dirname(destDir), ".adept-dir-export-"));
  try {
    const hashes: Record<string, string> = {};
    emitProgress("writing", "project.json");
    hashes["project.json"] = await copyFileBounded(
      snapshot.projectJson.filePath,
      path.join(staging, "project.json"),
      undefined,
      opts.signal,
    );
    if (snapshot.threadsFile) {
      hashes["threads.json"] = await copyFileBounded(
        snapshot.threadsFile.filePath,
        path.join(staging, "threads.json"),
        undefined,
        opts.signal,
      );
    }
    for (const seg of snapshot.segments) {
      hashes[`events/${seg.name}`] = await copyFileBounded(
        seg.filePath,
        path.join(staging, "events", seg.name),
        seg.maxBytes,
        opts.signal,
      );
    }
    for (const cas of snapshot.casDigests) {
      const rel = `objects/sha256/${cas.digest.slice(0, 2)}/${cas.digest}`;
      const actual = await copyFileBounded(cas.filePath, path.join(staging, rel), undefined, opts.signal);
      if (actual !== cas.digest) {
        throw new ServiceError("CORRUPT_STORE", `CAS checksum mismatch while exporting ${cas.digest}`);
      }
      hashes[rel] = actual;
    }

    await verifySnapshotPrefixInvariance(project, snapshot, opts.signal);
    const skills = transferredSkills(project.events.slice(0, snapshot.sequence));
    await fs.promises.writeFile(
      path.join(staging, "snapshot.json"),
      JSON.stringify({ schema: 2, seq: snapshot.sequence, hashes, skills }),
      { flag: "wx" },
    );
    emitProgress("publishing", path.basename(destDir));
    if (fs.existsSync(destDir)) {
      throw new ServiceError("INVALID_REQUEST", `Destination directory already exists: ${path.basename(destDir)}`, {
        fileProblem: "exists",
        file: path.basename(destDir),
      });
    }
    await fs.promises.rename(staging, destDir);
    syncDir(path.dirname(destDir));
    emitProgress("completed");

    return {
      operationId,
      direction: "export",
      format: "directory",
      projectId: snapshot.projectId,
      sequence: snapshot.sequence,
      readOnly: false,
      trusted: false,
      restored: [
        {
          kind: "directory-snapshot",
          id: snapshot.projectId,
          label: `Portable directory snapshot (${snapshot.sequence} events, ${snapshot.casDigests.length} CAS objects)`,
          status: "restored",
        },
      ],
      needsReconnect: [],
      excluded: snapshot.exclusions.map(ex => ({
        kind: ex.category,
        id: ex.category,
        label: ex.reason,
        status: "excluded" as const,
      })),
      missingExternalDatasets: [],
      skillsRequiringApproval: snapshot.skills,
      leanReverifyRequired: false,
      gitBundleAvailable: false,
      objectsVerified: snapshot.casDigests.length,
      entriesVerified: Object.keys(hashes).length,
      issues: snapshot.issues,
      destinationDisplay: path.basename(destDir),
      completedAt: new Date().toISOString(),
    };
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
    opts.onUnpinDigests?.(pinnedDigests);
  }
}

/**
 * Offline metadata-only inspection (Doc 51 §5.6 `adept archive inspect`).
 * ALWAYS returns `verified: false` and never extracts payload or registers the project.
 */
export async function inspectArchive(
  archivePath: string,
  opts: { signal?: AbortSignal; limits?: ZipLimits } = {},
): Promise<ArchiveInspectResult> {
  checkAbort(opts.signal);
  const resolved = path.resolve(archivePath);
  const format = await detectArchiveFormat(resolved);
  const issues: TransferIssue[] = [];

  if (format === "adept-zip") {
    const reader = await Zip64Reader.open(resolved, { limits: opts.limits, signal: opts.signal });
    try {
      let manifestEntry = null;
      let hasGitBundle = false;
      let hasGitRevisions = false;
      let hasReadme = false;
      for await (const entry of reader.entries({ signal: opts.signal })) {
        if (entry.name === "manifest.json" && !entry.isDirectory) manifestEntry = entry;
        else if (entry.name === "git/project.bundle" && !entry.isDirectory) hasGitBundle = true;
        else if (entry.name === "git/revisions.json" && !entry.isDirectory) hasGitRevisions = true;
        else if (entry.name === "README.md" && !entry.isDirectory) hasReadme = true;
      }
      if (!manifestEntry) {
        throw new ServiceError("CORRUPT_STORE", "Archive is missing required manifest.json");
      }
      const { data } = await reader.readEntryBuffer(manifestEntry, PROJECT_ARCHIVE_MAX_MANIFEST_BYTES);
      let manifest: ProjectArchiveManifestV1 | undefined;
      try {
        manifest = validateManifestCompatibility(data);
      } catch (err) {
        if (err instanceof ServiceError && err.failure.code === "PROJECT_TOO_NEW") {
          const details = (err.failure.details ?? {}) as Record<string, unknown>;
          issues.push({
            code: details.unsupportedFeatures ? "UNSUPPORTED_FEATURE" : "UNSUPPORTED_VERSION",
            severity: "error",
            blocking: true,
            message: err.failure.message,
            details,
          });
        } else {
          throw err;
        }
      }

      return {
        format: "adept-zip",
        verified: false,
        archiveBytes: reader.fileSize.toString(),
        ...(manifest ? { manifest } : {}),
        entryCount: Number(reader.entryCount),
        hasGitBundle,
        hasGitRevisions,
        hasReadme,
        issues,
      };
    } finally {
      await reader.close();
    }
  }

  if (format === "legacy-json") {
    const stat = await fs.promises.stat(resolved);
    const raw = JSON.parse(await fs.promises.readFile(resolved, "utf8")) as Record<string, unknown>;
    if (
      raw.schema !== 2 ||
      typeof raw.projectId !== "string" ||
      !Array.isArray(raw.events) ||
      typeof raw.objects !== "object" ||
      raw.objects === null
    ) {
      throw new ServiceError("CORRUPT_STORE", "Unsupported or malformed legacy JSON archive");
    }
    issues.push({
      code: "LEGACY_FORMAT",
      severity: "info",
      blocking: false,
      message: "Legacy JSON schema 2 archive detected.",
    });
    return {
      format: "legacy-json",
      verified: false,
      archiveBytes: String(stat.size),
      legacy: {
        schema: 2,
        projectId: raw.projectId,
        eventCount: raw.events.length,
        objectCount: Object.keys(raw.objects).length,
      },
      entryCount: Object.keys(raw.objects).length,
      hasGitBundle: false,
      hasGitRevisions: false,
      hasReadme: false,
      issues,
    };
  }

  // Directory snapshot format.
  const snapFile = path.join(resolved, "snapshot.json");
  if (!fs.existsSync(snapFile)) {
    throw new ServiceError("CORRUPT_STORE", "Directory archive is missing snapshot.json");
  }
  const snap = JSON.parse(await fs.promises.readFile(snapFile, "utf8")) as Record<string, unknown>;
  if (snap.schema !== 2 || typeof snap.hashes !== "object" || snap.hashes === null) {
    throw new ServiceError("CORRUPT_STORE", "Unsupported or malformed directory snapshot.json");
  }
  const pjPath = path.join(resolved, "project.json");
  const pj = fs.existsSync(pjPath)
    ? (JSON.parse(await fs.promises.readFile(pjPath, "utf8")) as { projectId?: string })
    : {};
  return {
    format: "directory",
    verified: false,
    archiveBytes: "0",
    legacy: {
      schema: 2,
      projectId: typeof pj.projectId === "string" ? pj.projectId : "unknown",
      eventCount: typeof snap.seq === "number" ? snap.seq : 0,
      objectCount: Object.keys(snap.hashes).length,
    },
    entryCount: Object.keys(snap.hashes).length,
    hasGitBundle: false,
    hasGitRevisions: false,
    hasReadme: false,
    issues,
  };
}

async function mkdirSafeNoLinks(rootDir: string, relDir: string) {
  if (!relDir || relDir === ".") return;
  const parts = relDir.split("/").filter(Boolean);
  let cur = rootDir;
  for (const part of parts) {
    cur = path.join(cur, part);
    const st = await fs.promises.lstat(cur).catch(() => null);
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new ServiceError("PROJECT_HAS_LINK", `Staging path collision or link at ${relDir}`);
      }
    } else {
      await fs.promises.mkdir(cur, { mode: 0o700 });
    }
  }
}

function mapArchiveEntryToStagingPath(archivePath: string): string | null {
  if (isControlArchivePath(archivePath)) return null;
  if (archivePath.startsWith("project/")) {
    return `.adept/${archivePath.slice("project/".length)}`;
  }
  if (archivePath.startsWith("objects/sha256/")) {
    return `.adept/${archivePath}`;
  }
  if (archivePath.startsWith("workspace/")) {
    return archivePath.slice("workspace/".length);
  }
  if (archivePath.startsWith("git/")) {
    return `.adept/imported-git/${archivePath.slice("git/".length)}`;
  }
  throw new ServiceError("CORRUPT_STORE", `Archive entry outside allowed schema: ${archivePath}`);
}

type ExtractedZipSummary = {
  manifest: ProjectArchiveManifestV1;
  archiveSha256: string;
  archiveBytes: bigint;
  uncompressedBytes: bigint;
  entriesVerified: number;
  objectsVerified: number;
  embeddedExternalEntries: Array<{
    datasetId: string;
    revision: number;
    digest: string;
    bytes: string;
    label: string;
    casPath: string;
  }>;
  linkedExternalEntries: Array<{ datasetId: string; revision: number; digest: string; bytes: string; label: string }>;
  missingExternalDatasets: MissingExternalDataset[];
  skillsRequiringApproval: ArchiveSkillSummary[];
  leanReverifyRequired: boolean;
  gitBundleVerified?: boolean;
  gitBundleAvailable: boolean;
  issues: TransferIssue[];
};

async function extractAndVerifyZipToStaging(
  archivePath: string,
  stagingDir: string,
  opts: {
    limits?: ZipLimits;
    signal?: AbortSignal;
    operationId: string;
    onProgress?: (progress: TransferProgress) => void;
    onEmbeddedExternalData?: RestoreArchiveOptions["onEmbeddedExternalData"];
  },
): Promise<ExtractedZipSummary> {
  const limits: Required<ZipLimits> = { ...DEFAULT_ZIP_LIMITS, ...opts.limits };
  const startedAt = new Date().toISOString();
  const reader = await Zip64Reader.open(archivePath, { limits, signal: opts.signal });
  let bytesProcessed = 0n;
  let filesProcessed = 0;

  const emitProgress = (
    phase: TransferPhase,
    totalBytes: bigint,
    totalFiles: number,
    projectId: string,
    label?: string,
  ) => {
    opts.onProgress?.(
      makeProgress(
        opts.operationId,
        opts.operationId,
        "import",
        "adept",
        projectId,
        phase,
        bytesProcessed,
        totalBytes,
        filesProcessed,
        totalFiles,
        startedAt,
        label,
      ),
    );
  };

  try {
    emitProgress("preflight", 0n, Number(reader.entryCount), "");
    const preflight = await reader.preflight({ signal: opts.signal });
    const totalBytes = preflight.totalUncompressedBytes;
    const totalFiles = Number(preflight.entryCount);

    // 1. Validate `mimetype` first entry, uncompressed, exact value.
    const mimeEntry = preflight.controlEntries.get("mimetype");
    if (!preflight.mimetypeFirst || preflight.mimetypeMethod !== ZIP_METHOD_STORE || !mimeEntry) {
      throw new ServiceError("CORRUPT_STORE", "Archive must start with uncompressed 'mimetype' entry");
    }
    const mimeRead = await reader.readEntryBuffer(mimeEntry, 256);
    if (mimeRead.data.toString("utf8") !== PROJECT_ARCHIVE_MIMETYPE) {
      throw new ServiceError(
        "CORRUPT_STORE",
        `Unexpected archive mimetype: ${mimeRead.data.toString("utf8").slice(0, 128)}`,
      );
    }

    // 2. Validate `manifest.json` BEFORE writing anything to disk (fail-closed PROJECT_TOO_NEW).
    const manifestEntry = preflight.controlEntries.get("manifest.json");
    if (!manifestEntry) {
      throw new ServiceError("CORRUPT_STORE", "Archive is missing required manifest.json");
    }
    const manifestRead = await reader.readEntryBuffer(manifestEntry, limits.maxManifestBytes);
    const manifest = validateManifestCompatibility(manifestRead.data);

    const inventoryEntry = preflight.controlEntries.get("inventory.ndjson");
    const checksumsEntry = preflight.controlEntries.get("checksums.sha256");
    if (!inventoryEntry || !checksumsEntry) {
      throw new ServiceError("CORRUPT_STORE", "Archive is missing inventory.ndjson or checksums.sha256");
    }

    // 3. Stream `inventory.ndjson` in bounded memory, verifying `inventorySha256` and building 256-bit multiset accumulator.
    let inventoryAcc = 0n;
    let physicalInventoryCount = 0;
    let physicalInventoryBytes = 0n;
    const embeddedExternalEntries: ExtractedZipSummary["embeddedExternalEntries"] = [];
    const linkedExternalEntries: ExtractedZipSummary["linkedExternalEntries"] = [];
    const embeddedCasDigests = new Set<string>();
    let invPathHashes = new BigUint64Array(Math.max(16, totalFiles + 16));
    let invPathCount = 0;

    {
      let leftover = "";
      let lineNumber = 0;
      const handleLine = (line: string) => {
        if (!line) return;
        lineNumber++;
        const item = parseInventoryLine(line, lineNumber);
        if (invPathCount >= invPathHashes.length) {
          const grown = new BigUint64Array(invPathHashes.length * 2);
          grown.set(invPathHashes);
          invPathHashes = grown;
        }
        invPathHashes[invPathCount++] = hash64Path(item.path);

        if (item.kind === "external-data-link") {
          linkedExternalEntries.push({
            datasetId: item.datasetId ?? item.path,
            revision: item.datasetRevision ?? Number(item.revision ?? 1),
            digest: item.sha256,
            bytes: item.bytes,
            label: item.label ?? item.datasetId ?? item.path,
          });
        } else if (item.kind === "external-data-embedded") {
          const casPath = item.casPath ?? `objects/sha256/${item.sha256.slice(0, 2)}/${item.sha256}`;
          embeddedCasDigests.add(item.sha256);
          embeddedExternalEntries.push({
            datasetId: item.datasetId ?? item.path,
            revision: item.datasetRevision ?? Number(item.revision ?? 1),
            digest: item.sha256,
            bytes: item.bytes,
            label: item.label ?? item.datasetId ?? item.path,
            casPath,
          });
        } else if (item.kind === "skill-reference") {
          // Logical reference only.
        } else {
          if (!isAllowedArchivePath(item.path)) {
            throw new ServiceError("CORRUPT_STORE", `Inventory contains disallowed path: ${item.path}`);
          }
          physicalInventoryCount++;
          physicalInventoryBytes += BigInt(item.bytes);
          inventoryAcc = addMultisetHash(inventoryAcc, `${item.path}\0${item.sha256}\0${item.bytes}`);
        }
      };

      const invDecoder = new StringDecoder("utf8");
      const invStreamRes = await reader.streamEntry(
        inventoryEntry,
        chunk => {
          leftover += invDecoder.write(chunk);
          let nl = leftover.indexOf("\n");
          while (nl !== -1) {
            const line = leftover.slice(0, nl).replace(/\r$/, "");
            leftover = leftover.slice(nl + 1);
            handleLine(line);
            nl = leftover.indexOf("\n");
          }
          if (Buffer.byteLength(leftover, "utf8") > MAX_INVENTORY_LINE_BYTES) {
            throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", "inventory.ndjson line exceeds 64 KiB limit");
          }
        },
        { signal: opts.signal, maxTotalRemaining: limits.maxTotalUncompressedBytes },
      );
      leftover += invDecoder.end();
      if (leftover.length > 0) {
        for (const rem of leftover.split("\n")) handleLine(rem.replace(/\r$/, ""));
      }
      if (invStreamRes.sha256 !== manifest.inventorySha256) {
        throw new ServiceError("CORRUPT_STORE", "inventory.ndjson SHA-256 does not match manifest.inventorySha256");
      }
      // Verify no duplicate inventory paths using compact sorted BigUint64Array.
      const usedInv = invPathHashes.subarray(0, invPathCount);
      usedInv.sort();
      for (let i = 1; i < usedInv.length; i++) {
        if (usedInv[i] === usedInv[i - 1]) {
          throw new ServiceError("CORRUPT_STORE", "inventory.ndjson contains duplicate entry paths");
        }
      }
      invPathHashes = new BigUint64Array(0);
    }

    // 4. Stream `checksums.sha256` in bounded memory into 256-bit multiset accumulator.
    let checksumsAcc = 0n;
    let checksumCount = 0;
    let sumPathHashes = new BigUint64Array(Math.max(16, totalFiles + 16));
    let sumPathCount = 0;
    {
      let leftover = "";
      let lineNumber = 0;
      const handleLine = (line: string) => {
        if (!line) return;
        lineNumber++;
        const m = /^([a-f0-9]{64})  (.+)$/.exec(line);
        if (!m) {
          throw new ServiceError("CORRUPT_STORE", `Malformed line ${lineNumber} in checksums.sha256`);
        }
        const [, sha256, entryPath] = m;
        if (entryPath === "checksums.sha256") {
          throw new ServiceError("CORRUPT_STORE", "checksums.sha256 must not reference itself");
        }
        if (sumPathCount >= sumPathHashes.length) {
          const grown = new BigUint64Array(sumPathHashes.length * 2);
          grown.set(sumPathHashes);
          sumPathHashes = grown;
        }
        sumPathHashes[sumPathCount++] = hash64Path(entryPath);
        checksumCount++;
        checksumsAcc = addMultisetHash(checksumsAcc, `${entryPath}\0${sha256}`);
      };

      const sumDecoder = new StringDecoder("utf8");
      await reader.streamEntry(
        checksumsEntry,
        chunk => {
          leftover += sumDecoder.write(chunk);
          let nl = leftover.indexOf("\n");
          while (nl !== -1) {
            const line = leftover.slice(0, nl).replace(/\r$/, "");
            leftover = leftover.slice(nl + 1);
            handleLine(line);
            nl = leftover.indexOf("\n");
          }
          if (Buffer.byteLength(leftover, "utf8") > 8192) {
            throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", "checksums.sha256 line too long");
          }
        },
        { signal: opts.signal, maxTotalRemaining: limits.maxTotalUncompressedBytes },
      );
      leftover += sumDecoder.end();
      if (leftover.length > 0) {
        for (const rem of leftover.split("\n")) handleLine(rem.replace(/\r$/, ""));
      }
      const usedSum = sumPathHashes.subarray(0, sumPathCount);
      usedSum.sort();
      for (let i = 1; i < usedSum.length; i++) {
        if (usedSum[i] === usedSum[i - 1]) {
          throw new ServiceError("CORRUPT_STORE", "checksums.sha256 contains duplicate entry paths");
        }
      }
      sumPathHashes = new BigUint64Array(0);
    }

    // Check free disk space on staging volume before extracting.
    try {
      const statfs = await fs.promises.statfs(stagingDir);
      const freeBytes = BigInt(statfs.bavail) * BigInt(statfs.bsize);
      if (freeBytes < totalBytes + 8n * 1024n * 1024n) {
        throw new ServiceError(
          "RESOURCE_LIMIT_EXCEEDED",
          `Insufficient free disk space to extract archive (need ${totalBytes} bytes, free ${freeBytes} bytes)`,
        );
      }
    } catch (err) {
      if (err instanceof ServiceError) throw err;
    }

    // 5. Stream-extract & verify EVERY entry against CRC32, SHA-256, exact LFH ranges, checksums.sha256, and inventory.ndjson.
    emitProgress("extracting", totalBytes, totalFiles, manifest.projectId);
    let remainingBudget = limits.maxTotalUncompressedBytes;
    let actualChecksumsAcc = 0n;
    let actualChecksumCount = 0;
    let actualInventoryAcc = 0n;
    let actualPayloadCount = 0;
    let actualPayloadBytes = 0n;
    let extractedCasCount = 0;
    const verifiedEmbeddedDigests = new Set<string>();
    let hasGitBundle = false;
    const exactStarts = new BigUint64Array(totalFiles);
    const exactEnds = new BigUint64Array(totalFiles);
    let exactRangeCount = 0;

    for await (const entry of reader.entries({ signal: opts.signal })) {
      checkAbort(opts.signal);
      if (entry.isDirectory) {
        throw new ServiceError("CORRUPT_STORE", `Unexpected directory entry in archive: ${entry.name}`);
      }
      if (!isAllowedArchivePath(entry.name)) {
        throw new ServiceError("CORRUPT_STORE", `Archive contains unexpected file outside schema: ${entry.name}`);
      }

      const mappedRel = mapArchiveEntryToStagingPath(entry.name);
      let outFh: fs.promises.FileHandle | null = null;
      try {
        if (mappedRel !== null) {
          const parentRel = path.posix.dirname(mappedRel);
          if (parentRel && parentRel !== ".") {
            await mkdirSafeNoLinks(stagingDir, parentRel);
          }
          const destFile = path.join(stagingDir, ...mappedRel.split("/"));
          const unixMode = (entry.externalAttr >>> 16) & 0o777;
          const fileMode = unixMode ? unixMode & 0o755 : 0o644;
          outFh = await fs.promises.open(destFile, "wx", fileMode);
        }

        const res = await reader.streamEntry(
          entry,
          async chunk => {
            if (outFh) {
              let off = 0;
              while (off < chunk.length) {
                const w = await outFh.write(chunk, off, chunk.length - off, null);
                if (w.bytesWritten <= 0) throw new Error("Short write during archive extraction");
                off += w.bytesWritten;
              }
            }
          },
          { signal: opts.signal, maxTotalRemaining: remainingBudget },
        );

        if (exactRangeCount < exactStarts.length) {
          exactStarts[exactRangeCount] = entry.localHeaderOffset;
          exactEnds[exactRangeCount] = res.actualLocalEnd;
          exactRangeCount++;
        }

        remainingBudget -= res.uncompressedSize;
        bytesProcessed += res.uncompressedSize;
        filesProcessed++;

        if (entry.name !== "checksums.sha256") {
          actualChecksumCount++;
          actualChecksumsAcc = addMultisetHash(actualChecksumsAcc, `${entry.name}\0${res.sha256}`);
        }

        if (!isControlArchivePath(entry.name)) {
          const casMatch = /^objects\/sha256\/([a-f0-9]{2})\/([a-f0-9]{64})$/.exec(entry.name);
          if (casMatch) {
            if (res.sha256 !== casMatch[2]) {
              throw new ServiceError("CORRUPT_STORE", `CAS object content hash mismatch: ${entry.name}`);
            }
            extractedCasCount++;
            if (embeddedCasDigests.has(casMatch[2])) {
              verifiedEmbeddedDigests.add(casMatch[2]);
            }
          }
          if (entry.name === "git/project.bundle") hasGitBundle = true;

          actualPayloadCount++;
          actualPayloadBytes += res.uncompressedSize;
          actualInventoryAcc = addMultisetHash(
            actualInventoryAcc,
            `${entry.name}\0${res.sha256}\0${res.uncompressedSize.toString()}`,
          );
        }

        if (filesProcessed % 64 === 0 || filesProcessed === totalFiles) {
          emitProgress("extracting", totalBytes, totalFiles, manifest.projectId, entry.name);
        }
      } finally {
        await outFh?.close();
      }
    }

    // 5b. Verify exact non-overlapping local entry ranges (accounting for actual LFH extraLen & Data Descriptors).
    if (exactRangeCount > 1) {
      const rangeOrder = new Int32Array(exactRangeCount);
      for (let i = 0; i < exactRangeCount; i++) rangeOrder[i] = i;
      rangeOrder.sort((a, b) => {
        if (exactStarts[a] !== exactStarts[b]) return exactStarts[a] < exactStarts[b] ? -1 : 1;
        if (exactEnds[a] !== exactEnds[b]) return exactEnds[a] < exactEnds[b] ? -1 : 1;
        return 0;
      });
      for (let i = 1; i < exactRangeCount; i++) {
        const prev = rangeOrder[i - 1];
        const curr = rangeOrder[i];
        if (exactEnds[prev] > exactStarts[curr]) {
          throw new ServiceError(
            "CORRUPT_STORE",
            "Archive contains overlapping local entry ranges (including LFH extra fields or Data Descriptors)",
          );
        }
      }
    }

    // 6. Verify 1-to-1 physical entry correspondence against `checksums.sha256`.
    if (actualChecksumCount !== checksumCount || actualChecksumsAcc !== checksumsAcc) {
      throw new ServiceError(
        "CORRUPT_STORE",
        "Physical archive entries do not match checksums.sha256 (missing, extra, or corrupted entry)",
      );
    }

    // 7. Verify promised embedded external datasets exist in CAS (CORRUPT_STORE takes priority over EXTERNAL_DATA_MISSING!).
    for (const emb of embeddedExternalEntries) {
      if (!verifiedEmbeddedDigests.has(emb.digest)) {
        throw new ServiceError(
          "CORRUPT_STORE",
          `Promised embedded external dataset is missing from archive CAS: ${emb.datasetId}@${emb.revision} (${emb.digest.slice(0, 12)})`,
        );
      }
    }

    // Strict 1-to-1 physical payload correspondence with `inventory.ndjson` (zero extra or missing files).
    if (
      actualPayloadCount !== physicalInventoryCount ||
      actualPayloadBytes !== physicalInventoryBytes ||
      actualInventoryAcc !== inventoryAcc
    ) {
      throw new ServiceError(
        "CORRUPT_STORE",
        `Physical payload entries (${actualPayloadCount}) do not match inventory.ndjson (${physicalInventoryCount}); extra or missing files detected`,
      );
    }

    // 8. Isolated replay & SQLite rebuild in staging (never trusts or runs external code).
    emitProgress("replaying", totalBytes, totalFiles, manifest.projectId);
    const opened = new Project(stagingDir, undefined, undefined, { expectedProjectId: manifest.projectId });
    const issues: TransferIssue[] = [];
    let objectsVerified = extractedCasCount;
    let missingExternalDatasets: MissingExternalDataset[] = [];
    let skillsRequiringApproval: ArchiveSkillSummary[] = [];
    let leanReverifyRequired = false;

    try {
      const verifyRes = opened.verify();
      if (!verifyRes.ok || verifyRes.sequence !== manifest.sequence) {
        throw new ServiceError(
          "CORRUPT_STORE",
          `Replayed journal sequence (${verifyRes.sequence}) does not match manifest (${manifest.sequence})`,
        );
      }
      objectsVerified = Math.max(verifyRes.objectsVerified, extractedCasCount);

      // Reconstruct transferred skill provenance from replayed journal (never auto-approved).
      const replayedSkills = transferredSkills(opened.events);
      skillsRequiringApproval = replayedSkills.map(s => ({
        sourceId: s.pin.sourceId,
        skillId: s.pin.skillId,
        version: s.pin.version,
        digest: s.pin.digest,
        distribution: s.distribution as "archived" | "bundled" | "reference",
        requires: [...s.requires],
      }));
      if (manifest.skills && canonical(manifest.skills) !== canonical(skillsRequiringApproval)) {
        throw new ServiceError("CORRUPT_STORE", "Replayed skill provenance does not match manifest.json");
      }

      // Bind embedded external datasets locally (without modifying journal events).
      const embeddedDigestSet = new Set<string>();
      for (const emb of embeddedExternalEntries) {
        const objPath = path.join(stagingDir, ".adept", "objects", "sha256", emb.digest.slice(0, 2), emb.digest);
        if (!fs.existsSync(objPath)) {
          throw new ServiceError(
            "CORRUPT_STORE",
            `Embedded external dataset object missing after extraction: ${emb.digest}`,
          );
        }
        embeddedDigestSet.add(emb.digest);
        opts.onEmbeddedExternalData?.(opened, {
          datasetId: emb.datasetId,
          revision: emb.revision,
          digest: emb.digest,
          objectPath: objPath,
        });
      }

      // Determine missing external datasets (journal external links without embedded bytes).
      const { items: journalExternal } = collectExternalDatasetStates(opened, undefined, opened.events.length);
      missingExternalDatasets = journalExternal
        .filter(d => !embeddedDigestSet.has(d.digest))
        .map(d => ({
          datasetId: d.datasetId,
          revision: d.revision,
          digest: d.digest,
          bytes: d.bytes,
          label: d.label,
          affectedResultIds: d.affectedResultIds,
        }));
      for (const miss of missingExternalDatasets) {
        issues.push({
          code: "EXTERNAL_DATA_MISSING",
          severity: "warning",
          blocking: false,
          subjectId: `${miss.datasetId}@${miss.revision}`,
          message: `External dataset ${miss.datasetId}@${miss.revision} is linked by hash only; project opens read-only until verified rebind.`,
          details: { digest: miss.digest, bytes: miss.bytes, affectedResultIds: miss.affectedResultIds },
        });
      }

      // Check Lean proof re-verification requirement.
      leanReverifyRequired =
        opened.events.some(e => e.type === "LeanFileChecked") ||
        [...opened.results.values()].some((m: ResultManifest) => m.artifacts.some(a => a.kind === "proof"));
      if (leanReverifyRequired) {
        issues.push({
          code: "LEAN_REVERIFY_REQUIRED",
          severity: "info",
          blocking: false,
          message: "Lean proof artifacts require local re-verification before QED.",
        });
      }
      if (skillsRequiringApproval.length > 0) {
        issues.push({
          code: "SKILL_NEEDS_REAPPROVAL",
          severity: "info",
          blocking: false,
          message: `${skillsRequiringApproval.length} project skill(s) require local review and approval before execution.`,
        });
      }
      issues.push({
        code: "TRUST_NOT_TRANSFERRED",
        severity: "info",
        blocking: false,
        message: "Restored project opens untrusted in supervised mode; local execution trust is never transferred.",
      });
    } finally {
      // Close all SQLite descriptors BEFORE atomic publish (Doc 51 §5.4).
      opened.close();
    }

    // 9. Verify Git bundle if present in isolated temp repo + fsck (never touches workspace).
    let gitBundleVerified: boolean | undefined;
    if (hasGitBundle) {
      emitProgress("verifying", totalBytes, totalFiles, manifest.projectId, "git/project.bundle");
      const bundleFile = path.join(stagingDir, ".adept", "imported-git", "project.bundle");
      const verifyTmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "adept-bundle-chk-"));
      try {
        await unbundleAndFsckBareRepo(verifyTmp, bundleFile, undefined, opts.signal);
        gitBundleVerified = true;
      } catch (err) {
        if (err instanceof ServiceError) throw err;
        throw new ServiceError("CORRUPT_STORE", `Git bundle verification failed: ${(err as Error).message}`);
      } finally {
        await fs.promises.rm(verifyTmp, { recursive: true, force: true }).catch(() => {});
      }
    }

    const { sha256: archiveSha256 } = await computeFileSha256(archivePath, opts.signal);

    return {
      manifest,
      archiveSha256,
      archiveBytes: reader.fileSize,
      uncompressedBytes: totalBytes,
      entriesVerified: filesProcessed,
      objectsVerified,
      embeddedExternalEntries,
      linkedExternalEntries,
      missingExternalDatasets,
      skillsRequiringApproval,
      leanReverifyRequired,
      gitBundleVerified,
      gitBundleAvailable: hasGitBundle,
      issues,
    };
  } finally {
    await reader.close();
  }
}

/**
 * Full offline verification of a `.adept`, legacy JSON, or directory archive (Doc 51 §5.6
 * `adept archive verify`): verifies all bytes, checksums, dependencies, journal replay, and
 * optional Git bundle in isolated staging without registering or modifying any project.
 */
export async function verifyArchive(
  archivePath: string,
  opts: {
    signal?: AbortSignal;
    limits?: ZipLimits;
    tempDir?: string;
    onProgress?: (progress: TransferProgress) => void;
  } = {},
): Promise<ArchiveVerifyResult> {
  checkAbort(opts.signal);
  const resolved = path.resolve(archivePath);
  const format = await detectArchiveFormat(resolved);
  const baseTmp = opts.tempDir ? path.resolve(opts.tempDir) : os.tmpdir();
  const staging = await fs.promises.mkdtemp(path.join(baseTmp, "adept-verify-"));

  try {
    if (format === "adept-zip") {
      const summary = await extractAndVerifyZipToStaging(resolved, staging, {
        limits: opts.limits,
        signal: opts.signal,
        operationId: randomUUID(),
        onProgress: opts.onProgress,
      });
      return {
        ok: true,
        format: "adept-zip",
        archiveSha256: summary.archiveSha256,
        archiveBytes: summary.archiveBytes.toString(),
        projectId: summary.manifest.projectId,
        sequence: summary.manifest.sequence,
        objectsVerified: summary.objectsVerified,
        entriesVerified: summary.entriesVerified,
        uncompressedBytes: summary.uncompressedBytes.toString(),
        missingExternalDatasets: summary.missingExternalDatasets,
        ...(summary.gitBundleVerified !== undefined ? { gitBundleVerified: summary.gitBundleVerified } : {}),
        issues: summary.issues,
      };
    }

    if (format === "legacy-json") {
      const { sha256, bytes } = await computeFileSha256(resolved, opts.signal);
      const target = path.join(staging, "replayed");
      Project.restore(resolved, target);
      const opened = new Project(target);
      try {
        const v = opened.verify();
        return {
          ok: true,
          format: "legacy-json",
          archiveSha256: sha256,
          archiveBytes: bytes.toString(),
          projectId: opened.projectId,
          sequence: v.sequence,
          objectsVerified: v.objectsVerified,
          entriesVerified: v.objectsVerified,
          uncompressedBytes: String(v.totalBytes),
          missingExternalDatasets: [],
          issues: [],
        };
      } finally {
        opened.close();
      }
    }

    // Directory snapshot verification.
    const target = path.join(staging, "replayed");
    const report = await restoreDirectorySnapshot(resolved, target, randomUUID(), opts.signal);
    return {
      ok: true,
      format: "directory",
      archiveSha256: digest(canonical({ projectId: report.projectId, sequence: report.sequence })),
      archiveBytes: "0",
      projectId: report.projectId,
      sequence: report.sequence,
      objectsVerified: report.objectsVerified,
      entriesVerified: report.entriesVerified,
      uncompressedBytes: "0",
      missingExternalDatasets: report.missingExternalDatasets,
      issues: report.issues,
    };
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

async function restoreDirectorySnapshot(
  srcDir: string,
  destDir: string,
  operationId: string,
  signal?: AbortSignal,
): Promise<RestoreReport> {
  const safe = async (name: string) => {
    if (
      !/^(project\.json|threads\.json|events\/seg-\d+\.ndjson|objects\/sha256\/[0-9a-f]{2}\/[0-9a-f]{64}|snapshot\.json)$/.test(
        name,
      )
    ) {
      throw new ServiceError("CORRUPT_STORE", `Unexpected file in directory snapshot: ${name}`);
    }
    let cur = srcDir;
    for (const part of name.split("/")) {
      cur = path.join(cur, part);
      if ((await fs.promises.lstat(cur)).isSymbolicLink()) {
        throw new ServiceError("PROJECT_HAS_LINK", `Linked file in directory snapshot: ${name}`);
      }
    }
    if (!(await fs.promises.stat(cur)).isFile()) {
      throw new ServiceError("CORRUPT_STORE", `Regular file required in directory snapshot: ${name}`);
    }
    return cur;
  };

  const meta = JSON.parse(await fs.promises.readFile(await safe("snapshot.json"), "utf8")) as {
    schema?: number;
    seq?: number;
    hashes?: Record<string, string>;
    skills?: unknown;
  };
  if (meta.schema !== 2 || !meta.hashes?.["project.json"] || "snapshot.json" in meta.hashes) {
    throw new ServiceError("CORRUPT_STORE", "Invalid directory snapshot.json");
  }

  const staging = await fs.promises.mkdtemp(path.join(path.dirname(destDir), ".adept-dir-restore-"));
  try {
    const store = path.join(staging, ".adept");
    for (const [name, expectedHash] of Object.entries(meta.hashes)) {
      const actual = await copyFileBounded(await safe(name), path.join(store, name), undefined, signal);
      if (actual !== expectedHash) {
        throw new ServiceError("CORRUPT_STORE", `Directory transfer checksum mismatch: ${name}`);
      }
    }
    const opened = new Project(staging);
    let sequence = 0;
    let projectId = "";
    let objectsVerified = 0;
    let missingExternalDatasets: MissingExternalDataset[] = [];
    let skills: ArchiveSkillSummary[] = [];
    try {
      const v = opened.verify();
      if (!v.ok || v.sequence !== meta.seq) {
        throw new ServiceError("CORRUPT_STORE", "Directory snapshot verification failed");
      }
      if (meta.skills !== undefined && canonical(meta.skills) !== canonical(transferredSkills(opened.events))) {
        throw new ServiceError("CORRUPT_STORE", "Skill transfer report mismatch");
      }
      sequence = v.sequence;
      projectId = opened.projectId;
      objectsVerified = v.objectsVerified;
      const ext = collectExternalDatasetStates(opened);
      missingExternalDatasets = ext.items.map(d => ({
        datasetId: d.datasetId,
        revision: d.revision,
        digest: d.digest,
        bytes: d.bytes,
        label: d.label,
        affectedResultIds: d.affectedResultIds,
      }));
      skills = transferredSkills(opened.events).map(s => ({
        sourceId: s.pin.sourceId,
        skillId: s.pin.skillId,
        version: s.pin.version,
        digest: s.pin.digest,
        distribution: s.distribution as "archived" | "bundled" | "reference",
        requires: [...s.requires],
      }));
    } finally {
      opened.close();
    }

    if (fs.existsSync(destDir)) {
      throw new ServiceError("INVALID_REQUEST", `Destination directory already exists: ${path.basename(destDir)}`, {
        fileProblem: "exists",
        file: path.basename(destDir),
      });
    }
    await fs.promises.rename(staging, destDir);
    syncDir(path.dirname(destDir));

    return {
      operationId,
      direction: "import",
      format: "directory",
      projectId,
      sequence,
      readOnly: missingExternalDatasets.length > 0,
      ...(missingExternalDatasets.length > 0 ? { readOnlyReason: "EXTERNAL_DATA_MISSING" as const } : {}),
      trusted: false,
      restored: [
        {
          kind: "journal",
          id: projectId,
          label: `Restored journal (${sequence} events, ${objectsVerified} CAS objects)`,
          status: "restored",
        },
      ],
      needsReconnect: missingExternalDatasets.map(d => ({
        kind: "external-dataset",
        id: `${d.datasetId}@${d.revision}`,
        label: d.label,
        status: "needs-reconnect" as const,
        digest: d.digest,
        bytes: d.bytes,
        affectedResultIds: d.affectedResultIds,
      })),
      excluded: [],
      missingExternalDatasets,
      skillsRequiringApproval: skills,
      leanReverifyRequired: false,
      gitBundleAvailable: false,
      objectsVerified,
      entriesVerified: Object.keys(meta.hashes).length,
      issues: [],
      destinationDisplay: path.basename(destDir),
      completedAt: new Date().toISOString(),
    };
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Restores a `.adept` (ZIP64), legacy JSON schema 2, or portable directory archive into a
 * brand-new destination directory via isolated same-volume staging, full byte + replay verification,
 * SQLite closure, and atomic directory publication (Doc 51 §§5.3-5.5).
 */
export async function restoreArchive(
  archivePath: string,
  destDir: string,
  opts: RestoreArchiveOptions = {},
): Promise<RestoreReport> {
  checkAbort(opts.signal);
  const resolvedSrc = path.resolve(archivePath);
  const resolvedDest = path.resolve(destDir);

  if (fs.existsSync(resolvedDest)) {
    throw new ServiceError("INVALID_REQUEST", `Restore destination already exists: ${path.basename(resolvedDest)}`, {
      fileProblem: "exists",
      file: path.basename(resolvedDest),
    });
  }
  if (resolvedDest === resolvedSrc || isInside(resolvedSrc, resolvedDest)) {
    throw new ServiceError("INVALID_REQUEST", "Restore destination cannot be inside the archive source");
  }

  const operationId = opts.operationId ?? randomUUID();
  const format = await detectArchiveFormat(resolvedSrc);
  const destParent = path.dirname(resolvedDest);
  await fs.promises.mkdir(destParent, { recursive: true });

  if (format === "directory") {
    return restoreDirectorySnapshot(resolvedSrc, resolvedDest, operationId, opts.signal);
  }

  if (format === "legacy-json") {
    const { sha256, bytes } = await computeFileSha256(resolvedSrc, opts.signal);
    Project.restore(resolvedSrc, resolvedDest);
    const opened = new Project(resolvedDest);
    try {
      const v = opened.verify();
      const ext = collectExternalDatasetStates(opened);
      const missingExternalDatasets: MissingExternalDataset[] = ext.items.map(d => ({
        datasetId: d.datasetId,
        revision: d.revision,
        digest: d.digest,
        bytes: d.bytes,
        label: d.label,
        affectedResultIds: d.affectedResultIds,
      }));
      return {
        operationId,
        direction: "import",
        format: "json",
        projectId: opened.projectId,
        sequence: v.sequence,
        archiveSha256: sha256,
        archiveBytes: bytes.toString(),
        readOnly: missingExternalDatasets.length > 0,
        ...(missingExternalDatasets.length > 0 ? { readOnlyReason: "EXTERNAL_DATA_MISSING" as const } : {}),
        trusted: false,
        restored: [
          {
            kind: "journal",
            id: opened.projectId,
            label: `Restored legacy JSON schema 2 (${v.sequence} events, ${v.objectsVerified} CAS objects)`,
            status: "restored",
          },
        ],
        needsReconnect: missingExternalDatasets.map(d => ({
          kind: "external-dataset",
          id: `${d.datasetId}@${d.revision}`,
          label: d.label,
          status: "needs-reconnect" as const,
          digest: d.digest,
          bytes: d.bytes,
          affectedResultIds: d.affectedResultIds,
        })),
        excluded: [],
        missingExternalDatasets,
        skillsRequiringApproval: [],
        leanReverifyRequired: opened.events.some(e => e.type === "LeanFileChecked"),
        gitBundleAvailable: false,
        objectsVerified: v.objectsVerified,
        entriesVerified: v.objectsVerified,
        issues: [
          {
            code: "LEGACY_FORMAT",
            severity: "info",
            blocking: false,
            message: "Restored from legacy JSON schema 2 archive.",
          },
        ],
        destinationDisplay: path.basename(resolvedDest),
        completedAt: new Date().toISOString(),
      };
    } finally {
      opened.close();
    }
  }

  // Private same-volume staging directory (0o700) so atomic rename succeeds with zero external writes.
  const stagingDir = await fs.promises.mkdtemp(path.join(destParent, ".adept-restore-"));
  try {
    await fs.promises.chmod(stagingDir, 0o700).catch(() => {});
    const summary = await extractAndVerifyZipToStaging(resolvedSrc, stagingDir, {
      limits: opts.limits,
      signal: opts.signal,
      operationId,
      onProgress: opts.onProgress,
      onEmbeddedExternalData: opts.onEmbeddedExternalData,
    });

    if (fs.existsSync(resolvedDest)) {
      throw new ServiceError("INVALID_REQUEST", `Restore destination already exists: ${path.basename(resolvedDest)}`, {
        fileProblem: "exists",
        file: path.basename(resolvedDest),
      });
    }
    await fs.promises.rename(stagingDir, resolvedDest);
    syncDir(destParent);

    const readOnly = summary.missingExternalDatasets.length > 0;
    const restored: RestoreCategoryItem[] = [
      {
        kind: "journal",
        id: summary.manifest.projectId,
        label: `Journal (${summary.manifest.sequence} events, SQLite index rebuilt)`,
        status: "restored",
      },
      {
        kind: "cas",
        id: "objects",
        label: `${summary.objectsVerified} verified CAS object(s)`,
        status: "restored",
      },
      ...summary.embeddedExternalEntries.map(e => ({
        kind: "external-dataset",
        id: `${e.datasetId}@${e.revision}`,
        label: `${e.label} (embedded verified copy)`,
        status: "restored" as const,
        digest: e.digest,
        bytes: e.bytes,
      })),
    ];

    const needsReconnect: RestoreCategoryItem[] = [
      ...summary.missingExternalDatasets.map(d => ({
        kind: "external-dataset",
        id: `${d.datasetId}@${d.revision}`,
        label: d.label,
        status: "needs-reconnect" as const,
        reason: "External dataset link requires local verified rebind (exact size + SHA-256).",
        digest: d.digest,
        bytes: d.bytes,
        affectedResultIds: d.affectedResultIds,
      })),
      ...summary.skillsRequiringApproval.map(s => ({
        kind: "skill",
        id: `${s.sourceId}:${s.skillId}@${s.version}`,
        label: `${s.skillId} (${s.version})`,
        status: "needs-reconnect" as const,
        reason: "Skill requires local review and approval before execution.",
        digest: s.digest,
      })),
      ...(summary.leanReverifyRequired
        ? [
            {
              kind: "lean",
              id: "lean-proofs",
              label: "Lean formal proofs",
              status: "needs-reconnect" as const,
              reason: "Local Lean re-verification required before QED.",
            },
          ]
        : []),
      ...(summary.gitBundleAvailable
        ? [
            {
              kind: "git",
              id: "git/project.bundle",
              label: "Verified Git history bundle",
              status: "needs-reconnect" as const,
              reason: "Available under .adept/imported-git/project.bundle for isolated user-triggered restoration.",
            },
          ]
        : []),
    ];

    const excluded: RestoreCategoryItem[] = summary.manifest.exclusions.map(ex => ({
      kind: ex.category,
      id: ex.category,
      label: ex.reason,
      status: "excluded" as const,
      ...(ex.bytes ? { bytes: ex.bytes } : {}),
    }));

    return {
      operationId,
      direction: "import",
      format: "adept",
      projectId: summary.manifest.projectId,
      sequence: summary.manifest.sequence,
      archiveSha256: summary.archiveSha256,
      archiveBytes: summary.archiveBytes.toString(),
      readOnly,
      ...(readOnly ? { readOnlyReason: "EXTERNAL_DATA_MISSING" as const } : {}),
      trusted: false,
      restored,
      needsReconnect,
      excluded,
      missingExternalDatasets: summary.missingExternalDatasets,
      skillsRequiringApproval: summary.skillsRequiringApproval,
      leanReverifyRequired: summary.leanReverifyRequired,
      gitBundleAvailable: summary.gitBundleAvailable,
      objectsVerified: summary.objectsVerified,
      entriesVerified: summary.entriesVerified,
      issues: summary.issues,
      destinationDisplay: path.basename(resolvedDest),
      completedAt: new Date().toISOString(),
    };
  } finally {
    await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

export { publishFile };
