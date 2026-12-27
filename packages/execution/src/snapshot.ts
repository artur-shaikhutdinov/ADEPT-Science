import * as fs from "node:fs";
import path from "node:path";
import { createGitRunner, type GitRunner, type GitRunnerOptions } from "./git.ts";
import {
  normalizeLogicalPath,
  ServiceError,
  type FrozenFileEntry,
  type FrozenFileOrigin,
  type FrozenSnapshot,
  type GitSnapshotMeta,
} from "../../contracts/src/index.ts";
import type { Project } from "../../storage/src/index.ts";

/**
 * Whether a path names the same place for every working directory. On Windows that takes a drive and a slash (`C:\x`) or
 * a network share (`\\server\share`): `\x` and `/x` are absolute for Node, but belong to the current drive.
 */
export function isFullPath(value: string, paths: typeof path.posix = path): boolean {
  return paths.isAbsolute(value) && (paths.sep === "/" || paths.parse(value).root.length > 1);
}

/** For a path that a client sends: it does not know the working directory of the host. `name` is the field for the error. */
export function assertFullPath(name: string, value: string) {
  if (isFullPath(value)) return;
  const rule = process.platform === "win32" ? "an absolute path with a drive or a network share" : "an absolute path";
  throw new ServiceError("INVALID_REQUEST", `${name} must be ${rule}`);
}

function isWithin(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function readGitMeta(git: GitRunner): {
  meta: GitSnapshotMeta | null;
  statusMap: Map<string, string>;
} {
  const statusMap = new Map<string, string>();
  if (git.unavailable) return { meta: null, statusMap };
  const top = git(["rev-parse", "--is-inside-work-tree"]);
  if (top.status !== 0 || top.stdout.trim() !== "true") {
    return { meta: null, statusMap };
  }
  const headRes = git(["rev-parse", "HEAD"]);
  const head = headRes.status === 0 ? headRes.stdout.trim() : null;
  const porcelain = git(["status", "--porcelain", "--untracked-files=all"]);
  let dirty = false;
  if (porcelain.status === 0) {
    for (const rawLine of porcelain.stdout.split(/\r?\n/)) {
      if (!rawLine) continue;
      dirty = true;
      const code = rawLine.slice(0, 2);
      let filePart = rawLine.slice(3).trim();
      if (filePart.startsWith('"') && filePart.endsWith('"')) {
        filePart = filePart.slice(1, -1);
      }
      const arrow = filePart.indexOf(" -> ");
      if (arrow >= 0) filePart = filePart.slice(arrow + 4);
      statusMap.set(filePart.replace(/\\/g, "/"), code);
    }
  }
  return { meta: { isRepo: true, head, dirty }, statusMap };
}

function classifyOrigin(
  git: GitRunner,
  logicalPath: string,
  gitMeta: GitSnapshotMeta | null,
  statusMap: Map<string, string>,
): FrozenFileOrigin {
  if (!gitMeta?.isRepo) return "untracked";
  const status = statusMap.get(logicalPath);
  if (status === "??") return "untracked";
  if (status) return "tracked-dirty";
  const tracked = git(["ls-files", "--error-unmatch", "--", logicalPath]);
  return tracked.status === 0 ? "tracked-clean" : "untracked";
}

function freezeOneFile(
  project: Project,
  realWorkspace: string,
  rawPath: string,
  gitMeta: GitSnapshotMeta | null,
  statusMap: Map<string, string>,
  git: GitRunner,
): FrozenFileEntry {
  const logicalPath = normalizeLogicalPath(rawPath);
  const fullPath = path.resolve(realWorkspace, logicalPath);
  if (!isWithin(realWorkspace, fullPath)) {
    throw new ServiceError("SANDBOX_DENIED", "Input path escapes workspace root: " + rawPath);
  }
  if (!fs.existsSync(fullPath)) {
    throw new ServiceError("INVALID_REQUEST", "File does not exist: " + logicalPath);
  }
  const realFile = fs.realpathSync(fullPath);
  if (!isWithin(realWorkspace, realFile)) {
    throw new ServiceError("SANDBOX_DENIED", "Symlink target escapes workspace root: " + logicalPath);
  }
  const stat = fs.statSync(realFile);
  if (!stat.isFile()) {
    throw new ServiceError("INVALID_REQUEST", "Selected path must be a regular file: " + logicalPath);
  }
  const bytes = fs.readFileSync(realFile);
  const digest = project.put(bytes);
  const origin = classifyOrigin(git, logicalPath, gitMeta, statusMap);
  return { logicalPath, digest, size: bytes.length, origin };
}

export function captureFrozenSnapshot(
  project: Project,
  workspaceRoot: string,
  entrypointPath: string,
  inputPaths: string[] = [],
  gitRunnerOrOptions?: GitRunner | GitRunnerOptions,
): FrozenSnapshot {
  const realWorkspace = fs.realpathSync(path.resolve(workspaceRoot));
  const git =
    typeof gitRunnerOrOptions === "function" ? gitRunnerOrOptions : createGitRunner(realWorkspace, gitRunnerOrOptions);
  const { meta, statusMap } = readGitMeta(git);
  const entrypoint = freezeOneFile(project, realWorkspace, entrypointPath, meta, statusMap, git);
  const seen = new Set<string>([entrypoint.logicalPath]);
  const inputs: FrozenFileEntry[] = [];
  for (const raw of inputPaths) {
    const normalized = normalizeLogicalPath(raw);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    inputs.push(freezeOneFile(project, realWorkspace, normalized, meta, statusMap, git));
  }
  inputs.sort((a, b) => (a.logicalPath < b.logicalPath ? -1 : a.logicalPath > b.logicalPath ? 1 : 0));
  const snapshot: FrozenSnapshot = { schema: 1, entrypoint, inputs, git: meta };
  if (git.unavailable) snapshot.gitUnavailable = git.unavailable;
  return snapshot;
}

export function materializeSnapshot(
  project: Project,
  snapshot: FrozenSnapshot,
  inputDir: string,
): { entrypointFile: string; inputFiles: string[] } {
  fs.mkdirSync(inputDir, { recursive: true });
  const writeReadOnly = (entry: FrozenFileEntry) => {
    const logical = normalizeLogicalPath(entry.logicalPath);
    const dest = path.resolve(inputDir, logical);
    if (!isWithin(path.resolve(inputDir), dest)) {
      throw new ServiceError("SANDBOX_DENIED", "Frozen entry escapes attempt input directory");
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const bytes = project.bytes(entry.digest);
    if (bytes.length !== entry.size) {
      throw new ServiceError("SERVICE_ERROR", "Frozen entry size mismatch for " + logical);
    }
    fs.writeFileSync(dest, bytes);
    try {
      fs.chmodSync(dest, 0o444);
    } catch {
      // Read-only mode is best effort (some file systems refuse chmod); the digest was checked above.
    }
    return dest;
  };
  const entrypointFile = writeReadOnly(snapshot.entrypoint);
  const inputFiles = snapshot.inputs.map(writeReadOnly);
  return { entrypointFile, inputFiles };
}

export function cleanupDirectory(dir: string) {
  if (!fs.existsSync(dir)) return;
  const makeWritable = (target: string) => {
    try {
      const stat = fs.lstatSync(target);
      if (stat.isDirectory()) {
        fs.chmodSync(target, 0o700);
        for (const child of fs.readdirSync(target)) {
          makeWritable(path.join(target, child));
        }
      } else if (!stat.isSymbolicLink()) {
        fs.chmodSync(target, 0o600);
      }
    } catch {
      // Best effort before removal: a path that is gone or cannot be changed fails the removal itself.
    }
  };
  makeWritable(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
