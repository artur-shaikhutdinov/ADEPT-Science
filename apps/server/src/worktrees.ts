import path from "node:path";
import { applyLines, differences } from "./hunks.ts";
import { open, lstat, realpath, mkdir, unlink, chmod, rename, link, copyFile, constants } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { reconcileApply, type ApplyIntent, type WorktreeObservation } from "../../../packages/execution/src/index.ts";
import {
  type WorktreeRemoval,
  worktreeRemovalSchema,
  worktreeIntentSchema,
  applyCheckpointSchema,
  applyDecisionSchema,
  type ApplySelection,
  type ApplyCheckpoint,
  type ApplyReceipt,
  type WorktreeCheckpoint,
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

export function conflict(message: string): never {
  throw new ServiceError("CONFIG_CONFLICT", message);
}

export async function git(run: AsyncGitRunner, args: string[]) {
  const result = await run(args, { timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) conflict("Git operation failed: " + args[0]);
  return result.stdout;
}

// Reject a link at any depth, including a link to another directory within the project.
export async function regular(root: string, name: string) {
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
      return { path: current, size: st.size, executable: Boolean(st.mode & 0o111) };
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
    } else if (event.type === "WorktreeRemoved") {
      const entry = result.get(String(event.data.worktreeId));
      if (entry) entry.status = "removed";
    } else if (event.type === "WorktreeSettled") {
      const { worktreeId, status } = worktreeCompletionSchema.parse(event.data);
      const entry = result.get(worktreeId);
      if (entry) entry.status = status;
    }
  }
  return result;
}

export const creating = new WeakSet<Project>();
export function checkpoints(project: Project) {
  const rows = new Map<string, WorktreeCheckpoint>();
  for (const event of project.events) {
    if (event.type === "WorktreeApplyRequested") {
      const { paths, worktreeId } = applyCheckpointSchema.parse(event.data);
      rows.set(event.eventId, { checkpointId: event.eventId, paths, worktreeId, status: "pending" });
    } else if (event.type === "WorktreeApplyDecided") {
      const { checkpointId, status } = applyDecisionSchema.parse(event.data);
      const entry = rows.get(checkpointId);
      if (entry) entry.status = status;
    }
  }
  return [...rows.values()].reverse();
}
// Integration changes the primary HEAD and index shared by every experiment.
export function requireSettledGit(project: Project) {
  const pending = new Set<string>();
  for (const e of project.events) {
    if (e.type === "WorktreeGitIntent") pending.add(e.eventId);
    if (e.type === "WorktreeGitCompleted") pending.delete(String(e.data.intentId));
  }
  if (pending.size) conflict("An interrupted Git operation needs recovery");
}
export type WorktreeContext = { project: Project; root: string; hostDir: string; trusted: boolean };

// Disallow removal while an agent is being started, including the interval
// before its SessionStarted receipt becomes visible.
const opening = new WeakMap<Project, Set<string>>();
export function isWorktreeOpening(project: Project, id?: string): boolean {
  const set = opening.get(project);
  if (!set?.size) return false;
  return id === undefined ? true : set.has(id);
}
export function worktreeBusy(project: Project): boolean {
  return creating.has(project) || isWorktreeOpening(project);
}
export async function inWorktree<T>(
  ctx: WorktreeContext,
  id: string,
  launch: (target: { id: string; directory: string; validate: () => Promise<void> }) => Promise<T>,
) {
  requireSettledGit(ctx.project);
  const set = opening.get(ctx.project) ?? new Set<string>();
  if (creating.has(ctx.project) || set.has(id)) conflict("Worktree is busy");
  opening.set(ctx.project, set);
  set.add(id);
  try {
    const { branch } = await managedDirectory(ctx, id);
    return await launch({
      id,
      directory: branch,
      validate: async () => {
        requireSettledGit(ctx.project);
        if ((await managedDirectory(ctx, id)).branch !== branch) conflict("Changed worktree");
      },
    });
  } finally {
    set.delete(id);
  }
}
export async function managedDirectory(ctx: WorktreeContext, id: string) {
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

export async function fingerprint(root: string, name: string) {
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
  const budget = { cells: 4_000_000, bytes: 128 * 1024 };
  async function small(root: string, name: string, expected: string) {
    const file = await regular(root, name);
    if (!file || file.size > budget.bytes) return;
    budget.bytes -= file.size;
    const handle = await open(file.path, "r");
    try {
      const bytes = Buffer.alloc(file.size);
      if ((await handle.read(bytes)).bytesRead !== bytes.length || digest(bytes) !== expected)
        conflict("File changed during diff");
      return bytes;
    } finally {
      await handle.close();
    }
  }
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
    let hunks;
    if (
      (initial || tracked.has(name)) &&
      current.digest &&
      experiment.digest &&
      current.digest !== experiment.digest &&
      current.executable === experiment.executable &&
      budget.bytes > 0
    ) {
      const before = await small(primary, name, current.digest);
      const after = before && (await small(branch, name, experiment.digest));
      if (before && after) hunks = differences(before, after, budget);
    }
    files.push({
      ...(hunks ? { hunks } : {}),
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
// Stage verified bytes beside the destination. A new path must still be absent at publication.
export async function replaceFile(
  project: Project,
  root: string,
  file: ApplyCheckpoint["files"][number],
  undo: boolean,
) {
  const expected = undo
    ? { digest: file.experiment, executable: file.experimentExecutable }
    : { digest: file.primary, executable: file.primaryExecutable };
  const next = undo
    ? { digest: file.primary, executable: file.primaryExecutable }
    : { digest: file.experiment, executable: file.experimentExecutable };
  const dest = path.join(root, file.path);
  const tmp = path.join(path.dirname(dest), ".adept-" + randomUUID() + ".tmp");
  const verify = async () => {
    if (!equal(await fingerprint(root, file.path), expected)) conflict("External edit: " + file.path);
  };
  await verify();
  if (!next.digest) {
    await unlink(dest);
    return;
  }
  await mkdir(path.dirname(dest), { recursive: true });
  await verify();
  project.copyObject(next.digest, tmp);
  try {
    if ((await hash(tmp)) !== next.digest) conflict("Invalid checkpoint content");
    if (process.platform !== "win32") await chmod(tmp, next.executable ? 0o755 : 0o644);
    await verify();
    if (expected.digest) await rename(tmp, dest);
    else {
      try {
        await link(tmp, dest);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP") {
          await copyFile(tmp, dest, constants.COPYFILE_EXCL);
        } else {
          throw err;
        }
      }
    }
  } finally {
    await unlink(tmp).catch(e => {
      if (e.code !== "ENOENT") throw e;
    });
  }
}

function receipt(
  project: Project,
  checkpointId: string,
  status: "applied" | "restored",
  requestId: string,
): ApplyReceipt {
  const { eventId } = project.commit({ type: "WorktreeApplyDecided", requestId, data: { checkpointId, status } });
  return { eventId, checkpointId, status };
}

const fileToken = (c: Contents) => (c.digest === null ? null : c.digest + ":" + (c.executable ? "x" : "-"));

async function inspectCheckpoint(ctx: WorktreeContext, checkpointId: string) {
  if (!ctx.trusted) throw new ServiceError("UNAUTHORIZED", "Worktrees require a trusted project");
  ctx.project.assertHealthy();
  const intentEvent = ctx.project.events.find(e => e.eventId === checkpointId && e.type === "WorktreeApplyRequested");
  if (!intentEvent) conflict("Missing worktree checkpoint");
  const data = applyCheckpointSchema.parse(intentEvent.data);
  const primary = await realpath(ctx.root);
  const state = await observe(await createAsyncGitRunner(primary, { sandbox: "off" }));
  const beforeFiles = new Map<string, string | null>();
  const afterFiles = new Map<string, string | null>();
  const currentFiles = new Map<string, string | null>();
  const applied: ApplyCheckpoint["files"] = [];
  const external: ApplyCheckpoint["files"] = [];
  for (const file of data.files) {
    const before = { digest: file.primary, executable: file.primaryExecutable };
    const after = { digest: file.experiment, executable: file.experimentExecutable };
    const now = await fingerprint(primary, file.path);
    beforeFiles.set(file.path, fileToken(before));
    afterFiles.set(file.path, fileToken(after));
    currentFiles.set(file.path, fileToken(now));
    if (equal(now, after)) applied.push(file);
    else if (!equal(now, before)) external.push(file);
  }
  const intent: ApplyIntent = {
    before: { head: data.head, indexDigest: data.indexDigest, files: beforeFiles },
    after: afterFiles,
  };
  const current: WorktreeObservation = { head: state.head, indexDigest: state.indexDigest, files: currentFiles };
  const recovery = reconcileApply(intent, current);
  return { data, applied, external, primary, recovery };
}

export async function restoreCheckpoint(
  ctx: WorktreeContext,
  checkpointId: string,
  requestId: string,
  preserveExternal = false,
) {
  const { project } = ctx;
  if (!ctx.trusted) throw new ServiceError("UNAUTHORIZED", "Worktrees require a trusted project");
  if (project.hasRequest(requestId)) return receipt(project, checkpointId, "restored", requestId);
  requireSettledGit(project);
  if (creating.has(project) || isWorktreeOpening(project)) conflict("Worktree operation in progress");
  creating.add(project);
  try {
    if (
      project.events.some(
        e => e.type === "WorktreeApplyDecided" && e.data.checkpointId === checkpointId && e.data.status === "restored",
      )
    )
      conflict("Already restored");
    const { applied, primary, recovery } = await inspectCheckpoint(ctx, checkpointId);
    if (recovery.state === "conflict" && (recovery.reason === "head" || recovery.reason === "index")) {
      throw new ServiceError("CONFIG_CONFLICT", "HEAD or index has changed", {
        checkpointId,
        reason: recovery.reason,
      });
    }
    if (recovery.state === "conflict" && recovery.reason === "files") {
      if (!preserveExternal) {
        throw new ServiceError("CONFIG_CONFLICT", "External edit: " + recovery.paths.join(", "), {
          checkpointId,
          reason: "files",
          externalPaths: recovery.paths,
          rollbackPaths: applied.map(f => f.path),
        });
      }
      for (const file of applied) await replaceFile(project, primary, file, true);
      const after = await inspectCheckpoint(ctx, checkpointId);
      if (after.applied.length || (after.recovery.state === "conflict" && after.recovery.reason !== "files"))
        conflict("Restore incomplete");
      return receipt(project, checkpointId, "restored", requestId);
    }
    if (recovery.state === "unchanged") {
      return receipt(project, checkpointId, "restored", requestId);
    }
    for (const file of applied) await replaceFile(project, primary, file, true);
    const after = await inspectCheckpoint(ctx, checkpointId);
    if (after.recovery.state !== "unchanged") conflict("Restore incomplete");
    return receipt(project, checkpointId, "restored", requestId);
  } finally {
    creating.delete(project);
  }
}

export async function applyWorktree(
  ctx: WorktreeContext,
  selection: ApplySelection,
  requestId: string,
): Promise<ApplyReceipt> {
  const { project } = ctx;
  if (!ctx.trusted) throw new ServiceError("UNAUTHORIZED", "Worktrees require a trusted project");
  requireSettledGit(project);
  if (creating.has(project) || isWorktreeOpening(project)) conflict("Worktree operation in progress");
  creating.add(project);
  try {
    const prior = project.events.find(e => e.requestId === requestId);
    if (prior) {
      const { worktreeId, reviewDigest, paths, choices } = prior.data;
      if (
        prior.type !== "WorktreeApplyRequested" ||
        canonical({ worktreeId, reviewDigest, paths, ...(choices ? { choices } : {}) }) !== canonical(selection)
      )
        throw new ServiceError("REQUEST_ID_REUSED", "Different worktree operation");
      const settled = project.events.find(
        e => e.type === "WorktreeApplyDecided" && e.data.checkpointId === prior.eventId,
      );
      if (settled) return { ...applyDecisionSchema.parse(settled.data), eventId: settled.eventId };
      const { recovery } = await inspectCheckpoint(ctx, prior.eventId);
      if (recovery.state !== "applied") conflict("Interrupted apply. Review checkpoint " + prior.eventId);
      return receipt(project, prior.eventId, "applied", randomUUID());
    }
    if (checkpoints(project).some(c => c.status === "pending"))
      conflict("Resolve the interrupted transfer before applying changes");
    const { primary, branch, info } = await managedDirectory(ctx, selection.worktreeId);
    const review = async () => {
      const diff = await diffWorktree(ctx, selection.worktreeId);
      if (diff.reviewDigest !== selection.reviewDigest) conflict("Worktree comparison changed");
      return diff;
    };
    const diff = await review();
    const choices = new Map(selection.choices?.map(c => [c.path, c]));
    if (
      choices.size !== (selection.choices?.length ?? 0) ||
      [...choices.keys()].some(name => !selection.paths.includes(name))
    )
      conflict("Invalid reviewed selection");
    const files = selection.paths.map(name => {
      const entry = diff.files.find(f => f.path === name);
      const pick = choices.get(name);
      if (!entry || entry.state === "applied" || (entry.state === "conflict") !== !!pick?.resolveConflict)
        conflict("Unresolved worktree change: " + name);
      if (pick?.hunks?.some(index => !entry.hunks?.[index])) conflict("Invalid hunk selection");
      const { path, primary, experiment, primaryExecutable, experimentExecutable } = entry;
      return { path, primary, experiment, primaryExecutable, experimentExecutable };
    });

    for (const file of files) {
      for (const [dir, expected] of [
        [primary, file.primary],
        [branch, file.experiment],
      ] as const) {
        if (!expected) continue;
        const source = await regular(dir, file.path);
        if (!source) conflict("Missing worktree source");
        await publish(project, source.path, true, h => {
          if (h !== expected) conflict("Changed worktree file");
        });
      }
    }
    for (const file of files) {
      const selected = choices.get(file.path)?.hunks;
      if (!selected) continue;
      const hunks = diff.files.find(f => f.path === file.path)?.hunks;
      if (!file.primary || !hunks) conflict("Hunks not available");
      file.experiment = project.put(applyLines(project.bytes(file.primary), hunks, selected));
    }
    const data = applyCheckpointSchema.parse({ ...selection, head: info.head, indexDigest: diff.primaryIndex, files });
    await review();
    const checkpoint = project.commit({ type: "WorktreeApplyRequested", requestId, data });
    try {
      for (const file of files) await replaceFile(project, primary, file, false);
      if ((await inspectCheckpoint(ctx, checkpoint.eventId)).recovery.state !== "applied") conflict("Incomplete apply");
    } catch (error) {
      throw new ServiceError("CONFIG_CONFLICT", "Inspect checkpoint " + checkpoint.eventId, {
        checkpointId: checkpoint.eventId,
        reason: error instanceof ServiceError ? error.message : "Write failed",
      });
    }
    return receipt(project, checkpoint.eventId, "applied", randomUUID());
  } finally {
    creating.delete(project);
  }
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
  requireSettledGit(project);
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

// Retire only a clean managed checkout. The Git branch and journal snapshot remain available.
export async function removeWorktree(ctx: WorktreeContext, target: WorktreeRemoval, requestId: string) {
  const { project } = ctx;
  if (!ctx.trusted) throw new ServiceError("UNAUTHORIZED", "Worktrees require a trusted project");
  project.assertHealthy();
  const data = worktreeRemovalSchema.parse(target);
  const prior = project.events.find(e => e.requestId === requestId);
  if (prior) {
    if (prior.type !== "WorktreeRemoved" || canonical(prior.data) !== canonical(data))
      throw new ServiceError("REQUEST_ID_REUSED", "Different removal request");
    return { ...data, eventId: prior.eventId };
  }
  requireSettledGit(project);
  if (
    creating.has(project) ||
    opening.get(project)?.has(data.worktreeId) ||
    checkpoints(project).some(c => c.worktreeId === data.worktreeId && c.status === "pending")
  )
    conflict("Worktree operation in progress");
  creating.add(project);
  try {
    const { primary, branch, info } = await managedDirectory(ctx, data.worktreeId);
    if (info.snapshot !== data.snapshot) conflict("Review the worktree snapshot first");
    const run = await createAsyncGitRunner(branch, { sandbox: "off" });
    const status = await git(run, [
      "status",
      "--porcelain=v1",
      "-z",
      "--ignored",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ]);
    const flags = await git(run, ["ls-files", "-v", "-z"]);
    if (status || flags.split("\0").some(row => row && !row.startsWith("H ")))
      conflict("Preserve unsaved, ignored or hidden files before removing this worktree");
    const main = await createAsyncGitRunner(primary, { sandbox: "off" });
    await managedDirectory(ctx, data.worktreeId);
    await git(main, ["worktree", "remove", "--", branch]);
    const { eventId } = project.commit({ type: "WorktreeRemoved", requestId, data });
    return { ...data, eventId };
  } finally {
    creating.delete(project);
  }
}
