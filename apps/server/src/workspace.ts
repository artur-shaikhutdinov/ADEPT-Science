import * as fs from "node:fs";
import path from "node:path";
import {
  createAsyncGitRunner,
  type AsyncGitRunner,
  type GitRunnerOptions,
} from "../../../packages/execution/src/index.ts";
import {
  digest,
  ServiceError,
  type WorkspaceDiffResult,
  type WorkspaceFileContent,
  type WorkspaceFileEntry,
  type WorkspaceGitStatus,
} from "../../../packages/contracts/src/index.ts";

const IGNORED_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "venv"]);
const MAX_READ_BYTES = 512 * 1024;
const MAX_LIST_ENTRIES = 500;

function isInsideBase(base: string, candidate: string): boolean {
  const rel = path.relative(base, candidate);
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveRealAncestor(target: string): string {
  let cur = target;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
}

function safeResolveInProject(root: string, relPath = ""): string {
  const resolvedBase = path.resolve(root);
  const base = fs.existsSync(resolvedBase) ? fs.realpathSync(resolvedBase) : resolvedBase;
  const cleaned = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const target = cleaned ? path.resolve(base, cleaned) : base;
  if (!isInsideBase(base, target)) {
    throw new ServiceError("INVALID_REQUEST", "Path escapes project root: " + relPath);
  }
  const realTarget = fs.existsSync(target) ? fs.realpathSync(target) : resolveRealAncestor(target);
  if (!isInsideBase(base, realTarget)) {
    throw new ServiceError("INVALID_REQUEST", "Symlink escapes project root: " + relPath);
  }
  return fs.existsSync(target) ? realTarget : target;
}

/**
 * The real path of an existing folder inside the project, for a terminal to start in. A relative path counts from the
 * project folder. Unlike the file paths of the window, `/x` is a full path here and not the file `x` of the project.
 */
export function resolveWorkspaceFolder(root: string, dir: string): string {
  const refused = (reason: string) => new ServiceError("INVALID_REQUEST", `${reason}: ${dir}`);
  let base: string;
  let folder: string;
  let isFolder: boolean;
  try {
    base = fs.realpathSync(root);
    folder = fs.realpathSync(path.resolve(root, dir));
    isFolder = fs.statSync(folder).isDirectory();
  } catch {
    throw refused("Folder not found");
  }
  if (!isInsideBase(base, folder)) throw refused("Folder escapes project root");
  if (!isFolder) throw refused("Not a directory");
  return folder;
}

export function listWorkspaceFiles(root: string, relDir = ""): WorkspaceFileEntry[] {
  const resolvedRoot = path.resolve(root);
  const base = fs.existsSync(resolvedRoot) ? fs.realpathSync(resolvedRoot) : resolvedRoot;
  const start = safeResolveInProject(base, relDir);
  if (!fs.existsSync(start)) return [];
  const stat = fs.statSync(start);
  if (!stat.isDirectory()) {
    throw new ServiceError("INVALID_REQUEST", "Not a directory: " + relDir);
  }

  const out: WorkspaceFileEntry[] = [];
  const walk = (dir: string, depth: number) => {
    if (out.length >= MAX_LIST_ENTRIES || depth > 5) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const ent of entries) {
      if (out.length >= MAX_LIST_ENTRIES) break;
      // A link, on Windows also a junction, is left out and not followed: only to look where it leads can already make
      // Windows contact another computer. Files and folders that OneDrive manages are no links here.
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(base, full).replace(/\\/g, "/");
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) continue;
        if (rel === ".adept/runtime" || rel.startsWith(".adept/objects")) continue;
        out.push({ path: rel, name: ent.name, kind: "dir" });
        if (ent.name !== ".adept") walk(full, depth + 1);
      } else if (ent.isFile()) {
        let sizeBytes = 0;
        try {
          sizeBytes = fs.statSync(full).size;
        } catch {
          // A file that vanished or cannot be read since readdir is listed with size 0.
        }
        out.push({ path: rel, name: ent.name, kind: "file", sizeBytes });
      }
    }
  };
  walk(start, 0);
  return out;
}

export function readWorkspaceFile(root: string, relPath: string): WorkspaceFileContent {
  if (typeof relPath !== "string" || !relPath.trim()) {
    throw new ServiceError("INVALID_REQUEST", "File path is required");
  }
  const full = safeResolveInProject(root, relPath);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    throw new ServiceError("INVALID_REQUEST", "File not found: " + relPath);
  }
  const buf = fs.readFileSync(full);
  const truncated = buf.length > MAX_READ_BYTES;
  const slice = truncated ? buf.subarray(0, MAX_READ_BYTES) : buf;
  return {
    path: relPath.replace(/\\/g, "/"),
    content: slice.toString("utf8"),
    sizeBytes: buf.length,
    digest: digest(buf),
    truncated,
  };
}

export async function getGitStatus(
  root: string,
  gitOrOptions?: AsyncGitRunner | GitRunnerOptions,
): Promise<WorkspaceGitStatus> {
  const runner = typeof gitOrOptions === "function" ? gitOrOptions : await createAsyncGitRunner(root, gitOrOptions);
  if (runner.unavailable) return { isGitRepo: false, branch: null, entries: [], gitUnavailable: runner.unavailable };
  const res = await runner(["status", "--porcelain=v1", "-b"], { timeout: 5000 });
  if (res.status !== 0 || res.error) {
    return { isGitRepo: false, branch: null, entries: [] };
  }
  const lines = (res.stdout || "").split(/\r?\n/).filter(Boolean);
  let branch: string | null = null;
  const entries: Array<{ status: string; path: string }> = [];
  for (const line of lines) {
    if (line.startsWith("## ")) {
      branch = line.slice(3).split("...")[0].trim();
    } else if (line.length >= 4) {
      entries.push({ status: line.slice(0, 2).trim() || "M", path: line.slice(3).trim() });
    }
  }
  return {
    isGitRepo: true,
    branch,
    entries,
    ...(runner.sandboxDriver !== "none" ? { gitSandboxed: true } : {}),
  };
}

export async function getTurnDiff(
  root: string,
  relPath?: string,
  gitOrOptions?: AsyncGitRunner | GitRunnerOptions,
): Promise<WorkspaceDiffResult> {
  const runner = typeof gitOrOptions === "function" ? gitOrOptions : await createAsyncGitRunner(root, gitOrOptions);
  const status = await getGitStatus(root, runner);
  if (!status.isGitRepo) {
    return status.gitUnavailable
      ? { isGitRepo: false, diff: "", untracked: [], gitUnavailable: status.gitUnavailable }
      : { isGitRepo: false, diff: "", untracked: [] };
  }
  const args = ["diff", "--no-color"];
  if (relPath) {
    safeResolveInProject(root, relPath);
    args.push("--", relPath);
  }
  const res = await runner(args, { timeout: 8000, maxBuffer: 2 * 1024 * 1024 });
  const untracked = status.entries.filter(e => e.status === "??").map(e => e.path);
  return {
    isGitRepo: true,
    diff: (res.stdout || "").slice(0, 512 * 1024),
    untracked,
    ...(runner.sandboxDriver !== "none" ? { gitSandboxed: true } : {}),
  };
}
