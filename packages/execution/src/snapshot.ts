import * as fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  normalizeLogicalPath,
  ServiceError,
  type FrozenFileEntry,
  type FrozenFileOrigin,
  type FrozenSnapshot,
  type GitSnapshotMeta,
} from "../../contracts/src/index.ts";
import type { Project } from "../../storage/src/index.ts";

function isWithin(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function readGitMeta(workspaceRoot: string): {
  meta: GitSnapshotMeta | null;
  statusMap: Map<string, string>;
} {
  const statusMap = new Map<string, string>();
  const top = spawnSync("git", ["-C", workspaceRoot, "rev-parse", "--is-inside-work-tree"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (top.status !== 0 || top.stdout.trim() !== "true") {
    return { meta: null, statusMap };
  }
  const headRes = spawnSync("git", ["-C", workspaceRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const head = headRes.status === 0 ? headRes.stdout.trim() : null;
  const porcelain = spawnSync(
    "git",
    ["-C", workspaceRoot, "status", "--porcelain", "--untracked-files=all"],
    { encoding: "utf8", windowsHide: true },
  );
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
  workspaceRoot: string,
  logicalPath: string,
  gitMeta: GitSnapshotMeta | null,
  statusMap: Map<string, string>,
): FrozenFileOrigin {
  if (!gitMeta?.isRepo) return "untracked";
  const status = statusMap.get(logicalPath);
  if (status === "??") return "untracked";
  if (status) return "tracked-dirty";
  const tracked = spawnSync("git", ["-C", workspaceRoot, "ls-files", "--error-unmatch", "--", logicalPath], {
    encoding: "utf8",
    windowsHide: true,
  });
  return tracked.status === 0 ? "tracked-clean" : "untracked";
}

function freezeOneFile(
  project: Project,
  realWorkspace: string,
  rawPath: string,
  gitMeta: GitSnapshotMeta | null,
  statusMap: Map<string, string>,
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
  const origin = classifyOrigin(realWorkspace, logicalPath, gitMeta, statusMap);
  return { logicalPath, digest, size: bytes.length, origin };
}

export function captureFrozenSnapshot(
  project: Project,
  workspaceRoot: string,
  entrypointPath: string,
  inputPaths: string[] = [],
): FrozenSnapshot {
  const realWorkspace = fs.realpathSync(path.resolve(workspaceRoot));
  const { meta, statusMap } = readGitMeta(realWorkspace);
  const entrypoint = freezeOneFile(project, realWorkspace, entrypointPath, meta, statusMap);
  const seen = new Set<string>([entrypoint.logicalPath]);
  const inputs: FrozenFileEntry[] = [];
  for (const raw of inputPaths) {
    const normalized = normalizeLogicalPath(raw);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    inputs.push(freezeOneFile(project, realWorkspace, normalized, meta, statusMap));
  }
  inputs.sort((a, b) => (a.logicalPath < b.logicalPath ? -1 : a.logicalPath > b.logicalPath ? 1 : 0));
  return { schema: 1, entrypoint, inputs, git: meta };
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
    } catch {}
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
    } catch {}
  };
  makeWritable(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
