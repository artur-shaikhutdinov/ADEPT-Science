import path from "node:path";
import { lstat, realpath, mkdir, unlink, chmod } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  worktreeIntentSchema,
  worktreeCompletionSchema,
  experimentSnapshotSchema,
  type WorktreeDiff,
  type WorktreeCreation,
  type WorktreeInfo,
} from "../../../packages/contracts/src/index.ts";
import type { Project } from "../../../packages/storage/src/index.ts";
import { isInside } from "../../../packages/execution/src/inside.ts";
import {
  canonical,
  digest,
  ServiceError,
  worktreeFileName,
  worktreePreviewSchema,
  type WorktreePreview,
} from "../../../packages/contracts/src/index.ts";
import { createAsyncGitRunner, type AsyncGitRunner } from "../../../packages/execution/src/git.ts";
import { hash, publish } from "./data.ts";

function conflict(message: string): never {
  throw new ServiceError("CONFIG_CONFLICT", message);
}

async function git(run: AsyncGitRunner, args: string[]) {
  const result = await run(args, { timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) conflict("Git operation failed: " + args[0]);
  return result.stdout;
}

// Reject a link at any depth, including a link to another directory within the project.
async function regular(root: string, name: string) {
  let current = root;
  const parts = worktreeFileName.parse(name).split("/");
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    let st;
    try {
      st = await lstat(current);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
    if (st.isSymbolicLink() || (await realpath(current)) !== current) conflict("Linked worktree entry: " + name);
    if (i === parts.length - 1) {
      if (!st.isFile() || st.nlink !== 1) conflict("Expected regular file: " + name);
      return { path: current, executable: Boolean(st.mode & 0o111) };
    }
    if (!st.isDirectory()) conflict("Expected directory: " + name);
  }
  return null;
}

async function observe(run: AsyncGitRunner) {
  const head = (await git(run, ["rev-parse", "--verify", "HEAD"])).trim();
  const index = await git(run, ["ls-files", "--stage", "-z"]);
  const status = await git(run, ["status", "--porcelain=v1", "--no-renames", "-z", "--untracked-files=all"]);
  return { head, indexDigest: digest(index), status };
}

// Only call for a user-trusted project. Never execute a checkout in order to inspect it.
export async function previewWorktree(
  root: string,
  trusted: boolean,
  includeNew: readonly string[] = [],
  excludeTracked: readonly string[] = [],
): Promise<WorktreePreview> {
  if (!trusted) throw new ServiceError("UNAUTHORIZED", "Worktrees require a trusted project");
  const base = await realpath(root);
  const run = await createAsyncGitRunner(base, { sandbox: "off" });
  if ((await git(run, ["rev-parse", "--show-prefix"])).trim() !== "") conflict("Select the repository root");
  const before = await observe(run);
  const changes = [];
  const names = new Set<string>();
  const include = new Set(includeNew);
  const exclude = new Set(excludeTracked);
  for (const line of before.status.split("\0")) {
    if (!line) continue;
    const status = line.slice(0, 2);
    const name = line.slice(3);
    if (/^\.adept(?:\/|$)/i.test(name)) continue;
    if (!worktreeFileName.safeParse(name).success || line[2] !== " " || names.has(name) || changes.length >= 4096)
      conflict("Unsupported or ambiguous worktree path");
    if (status.includes("U") || status === "AA" || status === "DD") conflict("Resolve Git conflicts before branching");
    names.add(name);
    const selected = status === "??" ? include.delete(name) : !exclude.delete(name);
    // Do not read untracked content until the author explicitly selects the file.
    const file = selected ? await regular(base, name) : null;
    if (selected && !file && !status.includes("D")) conflict("Working file disappeared: " + name);
    changes.push({
      path: name,
      status,
      selected,
      digest: file ? await hash(file.path) : null,
      executable: file?.executable ?? false,
    });
  }
  if (include.size || exclude.size) conflict("Selected files changed");
  const after = await observe(run);
  if (canonical(before) !== canonical(after)) conflict("Repository changed during inspection");
  const preview = worktreePreviewSchema.parse({ head: before.head, indexDigest: before.indexDigest, changes });
  return { ...preview, reviewDigest: digest(canonical(preview)) };
}

export function worktrees(project: Project) {
  const result = new Map<string, WorktreeInfo>();
  for (const event of project.events) {
    if (event.type === "WorktreeRequested") {
      const { worktreeId, head, snapshot } = worktreeIntentSchema.parse(event.data);
      result.set(worktreeId, { worktreeId, head, snapshot, status: "creating" });
    } else if (event.type === "WorktreeSettled") {
      const { worktreeId, status } = worktreeCompletionSchema.parse(event.data);
      const entry = result.get(worktreeId);
      if (entry) entry.status = status;
    }
  }
  return result;
}

const creating = new WeakSet<Project>();
export type WorktreeContext = { project: Project; root: string; hostDir: string; trusted: boolean };

async function managedDirectory(ctx: WorktreeContext, id: string) {
  if (!ctx.trusted) throw new ServiceError("UNAUTHORIZED", "Worktrees require a trusted project");
  ctx.project.assertHealthy();
  const info = worktrees(ctx.project).get(id);
  if (!info || info.status !== "created") conflict("Worktree is not ready");
  const primary = await realpath(ctx.root);
  const branch = path.join(await realpath(ctx.hostDir), "worktrees", info.worktreeId);
  if ((await realpath(branch)) !== branch || isInside(primary, branch)) conflict("Unexpected worktree directory");
  const run = await createAsyncGitRunner(primary, { sandbox: "off" });
  const records = (await git(run, ["worktree", "list", "--porcelain", "-z"])).split("\0\0");
  const match = records.find(row => row.split("\0")[0] === "worktree " + branch.split(path.sep).join("/"));
  if (!match?.split("\0").includes("branch refs/heads/adept/" + info.worktreeId))
    conflict("Worktree no longer belongs to this repository");
  return { primary, branch, info };
}

async function fingerprint(root: string, name: string) {
  const file = await regular(root, name);
  return { digest: file ? await hash(file.path) : null, executable: file?.executable ?? false };
}
type Contents = { digest: string | null; executable: boolean };
const equal = (a: Contents, b: Contents) => a.digest === b.digest && a.executable === b.executable;

export async function diffWorktree(ctx: WorktreeContext, id: string): Promise<WorktreeDiff> {
  const { primary, branch, info } = await managedDirectory(ctx, id);
  const snapshot = experimentSnapshotSchema.parse(JSON.parse(ctx.project.bytes(info.snapshot).toString("utf8")));
  if (snapshot.head !== info.head) conflict("Invalid snapshot base");
  const original = new Map(snapshot.changes.map(file => [file.path, file]));
  const [a, b] = await Promise.all([previewWorktree(primary, true), previewWorktree(branch, true)]);
  if (a.head !== info.head || b.head !== info.head) conflict("HEAD changed. Review the commit history first.");
  const primaryChanges = new Set(a.changes.map(file => file.path));
  const tracked = new Set(
    (
      await git(await createAsyncGitRunner(primary, { sandbox: "off" }), [
        "ls-tree",
        "-r",
        "--name-only",
        "-z",
        info.head,
      ])
    ).split("\0"),
  );
  const names = new Set([...original.keys(), ...b.changes.map(file => file.path)]);
  const files: WorktreeDiff["files"] = [];
  for (const name of Array.from(names).sort()) {
    const initial = original.get(name);
    const experiment = await fingerprint(branch, name);
    if (initial && equal(initial, experiment)) continue;
    const current = await fingerprint(primary, name);
    // A file ignored by the primary checkout does not appear in status. It may still belong to the author.
    const unchanged = initial
      ? equal(initial, current)
      : !primaryChanges.has(name) && tracked.has(name) === (current.digest !== null);
    const state = equal(current, experiment) ? "applied" : unchanged ? "ready" : "conflict";
    files.push({
      path: name,
      primary: current.digest,
      experiment: experiment.digest,
      primaryExecutable: current.executable,
      experimentExecutable: experiment.executable,
      state,
    });
  }
  const report = {
    worktreeId: id,
    snapshot: info.snapshot,
    primaryIndex: a.indexDigest,
    experimentIndex: b.indexDigest,
    files,
  };
  return { ...report, reviewDigest: digest(canonical(report)) };
}
export async function createWorktree(
  project: Project,
  root: string,
  hostDir: string,
  trusted: boolean,
  requestId: string,
  selection: WorktreeCreation,
): Promise<WorktreeInfo> {
  if (!trusted) throw new ServiceError("UNAUTHORIZED", "Worktrees require a trusted project");
  project.assertHealthy();
  const prior = project.events.find(e => e.requestId === requestId);
  if (prior) {
    const { reviewDigest, includeNew, excludeTracked } = prior.data;
    if (
      prior.type !== "WorktreeRequested" ||
      canonical({ reviewDigest, includeNew, excludeTracked }) !== canonical(selection)
    )
      throw new ServiceError("REQUEST_ID_REUSED", "Different worktree request");
    return worktrees(project).get(String(prior.data.worktreeId))!;
  }
  if (creating.has(project)) conflict("A worktree is being created");
  creating.add(project);
  try {
    const base = await realpath(root);
    const parent = path.join(await realpath(hostDir), "worktrees");
    if (isInside(base, parent)) conflict("Worktrees must be outside the project");
    const inspect = async () => {
      const preview = await previewWorktree(base, true, selection.includeNew, selection.excludeTracked);
      if (preview.reviewDigest !== selection.reviewDigest) conflict("Review the changed worktree snapshot");
      return preview;
    };
    const preview = await inspect();
    const changes = preview.changes.filter(f => f.selected);
    const objects: string[] = [];
    for (const change of changes) {
      if (!change.digest) continue;
      const file = await regular(base, change.path);
      if (!file) conflict("Missing input");
      objects.push(
        await publish(project, file.path, true, h => {
          if (h !== change.digest) conflict("Changed input");
        }),
      );
    }
    const snapshot = project.json({ head: preview.head, changes });
    const worktreeId = randomUUID();
    await mkdir(parent, { recursive: true, mode: 0o700 });
    if ((await lstat(parent)).isSymbolicLink() || (await realpath(parent)) !== parent)
      conflict("Unsafe worktree directory");
    const target = path.join(parent, worktreeId);
    const run = await createAsyncGitRunner(base, { sandbox: "off" });
    await inspect();
    project.commit({
      type: "WorktreeRequested",
      requestId,
      data: { ...selection, worktreeId, head: preview.head, snapshot, objects },
    });
    const finish = (status: "created" | "failed") =>
      project.commit({ type: "WorktreeSettled", requestId: randomUUID(), data: { worktreeId, status } });
    try {
      await git(run, ["worktree", "add", "-q", "-b", "adept/" + worktreeId, target, preview.head]);
      if ((await realpath(target)) !== target) conflict("Unexpected worktree path");
      for (const change of changes) {
        const dest = path.join(target, change.path);
        if (await regular(target, change.path)) await unlink(dest);
        if (change.digest) {
          await mkdir(path.dirname(dest), { recursive: true });
          if (await regular(target, change.path)) conflict("Unexpected target file");
          project.copyObject(change.digest, dest);
          if ((await hash(dest)) !== change.digest) conflict("Snapshot copy failed verification");
          if (process.platform !== "win32") await chmod(dest, change.executable ? 0o755 : 0o644);
        }
      }
    } catch (error) {
      finish("failed");
      throw error;
    }
    finish("created");
    return { worktreeId, head: preview.head, snapshot, status: "created" };
  } finally {
    creating.delete(project);
  }
}
