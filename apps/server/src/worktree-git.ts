import { createReadStream } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { lstat, readFile, writeFile, mkdtemp, rm, unlink, open, rename, realpath, copyFile } from "node:fs/promises";
import {
  canonical,
  digest,
  experimentSnapshotSchema,
  gitIntent,
  ServiceError,
  type GitApproval,
  type GitPlan,
  type GitStepReceipt,
} from "../../../packages/contracts/src/index.ts";
import { createAsyncGitRunner } from "../../../packages/execution/src/git.ts";
import {
  conflict,
  creating,
  isWorktreeOpening,
  managedDirectory,
  git,
  regular,
  diffWorktree,
  fingerprint,
  replaceFile,
  checkpoints,
  requireSettledGit,
  type WorktreeContext,
} from "./worktrees.ts";
import { publish, hash } from "./data.ts";

const oid = (s: string) => gitIntent.shape.target.parse(s.trim());
const safeRef = (id: string) => "refs/heads/adept-integration/" + id;
async function prepare(ctx: WorktreeContext, id: string, dir: string) {
  const { project } = ctx;
  requireSettledGit(project);
  const { primary, branch, info } = await managedDirectory(ctx, id);
  if (checkpoints(project).some(c => c.status === "pending")) conflict("A checkpoint needs recovery");
  const aborted = new Set(
    project.events.filter(e => e.type === "WorktreeGitCompleted" && e.data.aborted === true).map(e => e.data.intentId),
  );
  const history = project.events.filter(
    e => e.type === "WorktreeGitIntent" && e.data.worktreeId === id && !aborted.has(e.eventId),
  );
  const latest = history.at(-1);
  if (latest && !project.events.some(e => e.type === "WorktreeGitCompleted" && e.data.intentId === latest.eventId))
    conflict("Retry the interrupted Git decision first");
  const previous = latest && gitIntent.parse(latest.data);
  const initial = experimentSnapshotSchema.parse(JSON.parse(project.bytes(info.snapshot).toString()));
  const diff = await diffWorktree(ctx, id);
  if (initial.head !== info.head || (previous && previous.base !== info.head)) conflict("Base changed");
  const run = await createAsyncGitRunner(primary);
  const scratch = await createAsyncGitRunner(primary, { scratchIndex: path.join(dir, "index") });
  const step =
    !previous && initial.changes.length ? "author" : previous?.step === "experiment" ? "merge" : "experiment";
  const base = info.head;
  const parent = previous?.target ?? base;
  const integration = safeRef(id);
  if (previous && oid(await git(run, ["rev-parse", "--verify", integration])) !== parent)
    conflict("Integration branch has changed");
  const ref = step === "merge" ? (await git(run, ["symbolic-ref", "HEAD"])).trim() : integration;
  const files = diff.files.map(({ path, primary, experiment, primaryExecutable, experimentExecutable }) => ({
    path,
    primary,
    experiment,
    primaryExecutable,
    experimentExecutable,
  }));
  const inputs =
    step === "author"
      ? initial.changes
      : files.map(f => ({ path: f.path, digest: f.experiment, executable: f.experimentExecutable }));
  const message =
    step === "author"
      ? "Record selected author changes"
      : step === "experiment"
        ? "Record experiment " + id
        : "Fast-forward " + ref;
  const author = (await git(run, ["var", "GIT_AUTHOR_IDENT"])).replace(/ \d+ [+-]\d+\s*$/, "");
  let target = parent;
  if (step !== "merge") {
    if (inputs.length === 0) conflict("No changes to commit");
    await git(scratch, ["read-tree", parent]);
    const parentModes = new Map<string, string>();
    if (process.platform === "win32") {
      const stagedEntries = await git(scratch, ["ls-files", "--stage", "-z"]);
      for (const row of stagedEntries.split("\0")) {
        if (!row) continue;
        const m = /^(\d{6}) [0-9a-f]+ \d\t(.+)$/.exec(row);
        if (m) parentModes.set(m[2], m[1]);
      }
    }
    for (const [index, input] of inputs.entries()) {
      if (!input.digest) {
        await git(scratch, ["update-index", "--force-remove", "--", input.path]);
        continue;
      }
      const file = path.join(dir, "file-" + index);
      if (step === "author") project.copyObject(input.digest, file);
      else {
        const source = await regular(branch, input.path);
        if (!source) conflict("Missing experiment file");
        await copyFile(source.path, file);
      }
      if ((await hash(file)) !== input.digest) conflict("Source changed");
      const blob = oid(await git(scratch, ["hash-object", "-w", "--path=" + input.path, "--", file]));
      const mode =
        process.platform === "win32" && parentModes.get(input.path) === "100755"
          ? "100755"
          : input.executable
            ? "100755"
            : "100644";
      await git(scratch, ["update-index", "--add", "--cacheinfo", mode, blob, input.path]);
    }
    target = oid(await git(scratch, ["write-tree"]));
  } else {
    if (previous?.diff !== diff.reviewDigest) conflict("Changed files or index after commit review");
    await git(run, ["merge-base", "--is-ancestor", base, parent]);
  }
  const args = ["diff", step === "merge" ? base : parent, target, "--"];
  const patch = await git(run, args);
  if (!patch || Buffer.byteLength(patch) > 1024 * 1024) conflict("Empty or oversized Git diff");
  const paths = (await git(run, ["diff", "--no-renames", "--name-only", "-z", args[1], target, "--"]))
    .split("\0")
    .filter(Boolean);
  const allowed = new Set(inputs.map(f => f.path));
  if (step === "merge") for (const f of initial.changes) allowed.add(f.path);
  if (paths.some(name => !allowed.has(name))) conflict("Unexpected paths in Git tree");
  const view = { step, worktreeId: id, base, parent, ref, patch, paths, message, author, target } as const;
  const plan: GitPlan = { ...view, reviewDigest: digest(canonical({ ...view, diff: diff.reviewDigest })) };
  return { plan, run, primary, branch, files, diff, initial };
}

export async function previewGit(ctx: WorktreeContext, id: string) {
  if (!ctx.trusted) throw new ServiceError("UNAUTHORIZED", "Trusted project required");
  if (creating.has(ctx.project)) conflict("Worktree is busy");
  const pending = await interrupted(ctx, id);
  if (pending) return pending.plan;
  const temp = await mkdtemp(path.join(ctx.hostDir, "git-preview-"));
  try {
    return (await prepare(ctx, id, temp)).plan;
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 4 });
  }
}

// A matching index hash alone cannot distinguish our crash residue from a
// different Git client staging the same bytes. Keep ownership outside the project.
function marker(ctx: WorktreeContext, primary: string, reviewDigest: string) {
  return path.join(ctx.hostDir, "index-owner-" + digest(canonical([primary, reviewDigest])));
}
async function identity(lock: string) {
  const stat = await lstat(lock, { bigint: true });
  return lockId(stat);
}
function lockId(stat: import("node:fs").BigIntStats) {
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ino) conflict("Unexpected Git index lock");
  return [stat.dev, stat.ino, stat.birthtimeNs].join("/");
}
async function verifyOwnership(lock: string, owner: string) {
  const current = await identity(lock);
  if (current !== (await readFile(owner, "utf8").catch(() => null))) conflict("Another Git index lock exists");
}
// Install only the reviewed paths in a copy of the current index. Preserve
// unrelated staged entries and their working bytes across the fast-forward.
async function integrate(
  ctx: WorktreeContext,
  state: Awaited<ReturnType<typeof prepare>>,
  dir: string,
  record: (backups: string[]) => void,
) {
  const { primary, plan, files, diff, initial, run } = state;
  if (diff.files.some(f => f.state === "conflict")) conflict("Resolve conflicting files before merging");
  for (const entry of initial.changes) {
    const now = await fingerprint(primary, entry.path);
    if (now.digest !== entry.digest || now.executable !== entry.executable)
      conflict("Author input has changed: " + entry.path);
  }
  const index = path.join(primary, ".git", "index");
  if ((await realpath(index)) !== index) conflict("Unexpected primary index location");
  const scratch = path.join(dir, "staged");
  const staged = await createAsyncGitRunner(primary, { scratchIndex: scratch });
  const lock = index + ".lock";
  const owner = marker(ctx, primary, plan.reviewDigest);
  const handle = await open(lock, "wx");
  let ours = false;
  let fileId: string | undefined;
  let installed = false;
  try {
    fileId = lockId(await handle.stat({ bigint: true }));
    await writeFile(owner, fileId, { flag: "wx", mode: 0o600 });
    ours = true;
    const before = await publish(ctx.project, index);
    await copyFile(index, scratch);
    if ((await hash(scratch)) !== before) conflict("Index changed during merge");
    const affected = [...new Set([...initial.changes, ...files].map(f => f.path))].sort();
    if (affected.length) {
      const present = new Map<string, { mode: string; oid: string }>();
      for (let offset = 0; offset < affected.length; offset += 100) {
        const chunk = affected.slice(offset, offset + 100);
        const treeOut = await git(staged, [
          "ls-tree",
          "-r",
          "-z",
          plan.target,
          "--",
          ...chunk.map(n => ":(literal)" + n),
        ]);
        for (const row of treeOut.split("\0")) {
          if (!row) continue;
          const m = /^(\d{6}) blob ([0-9a-f]{40}|[0-9a-f]{64})\t(.+)$/.exec(row);
          if (!m) conflict("Unexpected Git tree entry");
          present.set(m[3], { mode: m[1], oid: m[2] });
        }
      }
      for (const name of affected) {
        const entry = present.get(name);
        if (entry) {
          await git(staged, ["update-index", "--add", "--cacheinfo", entry.mode, entry.oid, name]);
        } else {
          await git(staged, ["update-index", "--force-remove", "--", name]);
        }
      }
    }
    const after = await publish(ctx.project, scratch);
    const unchanged = async () => {
      if (
        (await hash(index)) !== before ||
        (await git(run, ["symbolic-ref", "HEAD"])).trim() !== plan.ref ||
        oid(await git(run, ["rev-parse", "HEAD"])) !== plan.base
      )
        conflict("Primary branch changed");
    };
    await unchanged();
    if ((await diffWorktree(ctx, plan.worktreeId)).reviewDigest !== diff.reviewDigest)
      conflict("Working files changed");
    await verifyOwnership(lock, owner);
    await handle.writeFile(createReadStream(scratch));
    await handle.sync();
    await handle.close();
    if ((await hash(lock)) !== after) conflict("Invalid target index");
    record([before, after]);
    const written = [];
    try {
      for (const file of files) {
        if (file.primary === file.experiment && file.primaryExecutable === file.experimentExecutable) continue;
        await replaceFile(ctx.project, primary, file, false);
        written.push(file);
      }
      await unchanged();
      await git(run, ["update-ref", "-m", plan.message, plan.ref, plan.target, plan.base]);
    } catch (error) {
      // If the reference did advance, never roll its files back behind Git.
      if (oid(await git(run, ["rev-parse", plan.ref])) === plan.base) {
        for (const file of written.reverse()) await replaceFile(ctx.project, primary, file, true);
      }
      throw error;
    }
    installed = true;
    await verifyOwnership(lock, owner);
    if ((await hash(lock)) !== after) conflict("Index lock changed");
    await rename(lock, index);
    await unlink(owner).catch(() => {});
  } finally {
    await handle.close();
    if (!installed && fileId && (await identity(lock)) === fileId) {
      await unlink(lock);
      if (ours) await unlink(owner);
    }
  }
}

export async function confirmGit(
  ctx: WorktreeContext,
  approval: GitApproval,
  requestId: string,
): Promise<GitStepReceipt> {
  const { project } = ctx;
  if (!ctx.trusted) throw new ServiceError("UNAUTHORIZED", "Trusted project required");
  project.assertHealthy();
  if (creating.has(project) || isWorktreeOpening(project, approval.worktreeId)) conflict("Worktree is busy");
  const prior = project.events.find(e => e.requestId === requestId);
  if (prior) {
    if (prior.type === "WorktreeGitCompleted" && prior.data.reviewDigest === approval.reviewDigest) {
      const intent = project.events.find(e => e.eventId === prior.data.intentId);
      if (intent?.data.worktreeId === approval.worktreeId && intent.data.step === approval.step)
        return { ...approval, ref: String(intent.data.ref), commit: String(prior.data.commit) };
    }
    if (prior.type !== "WorktreeGitIntent") throw new ServiceError("REQUEST_ID_REUSED", "Different Git request");
    const data = gitIntent.parse(prior.data);
    if (
      prior.type !== "WorktreeGitIntent" ||
      data.reviewDigest !== approval.reviewDigest ||
      data.step !== approval.step ||
      data.worktreeId !== approval.worktreeId
    )
      throw new ServiceError("REQUEST_ID_REUSED", "Different Git request");
    if (
      !project.events.some(
        e => e.type === "WorktreeGitCompleted" && e.data.intentId === prior.eventId && !e.data.aborted,
      )
    )
      conflict("Check interrupted Git operation before retry");
    return { ...approval, ref: data.ref, commit: data.target };
  }
  const dir = await mkdtemp(path.join(ctx.hostDir, "git-confirm-"));
  if (creating.has(project)) {
    await rm(dir, { recursive: true });
    conflict("Worktree is busy");
  }
  creating.add(project);
  try {
    const pending = await interrupted(ctx, approval.worktreeId);
    if (pending) {
      if (pending.plan.reviewDigest !== approval.reviewDigest || pending.plan.step !== approval.step)
        conflict("Review interrupted Git operation first");
      return { ...approval, ...(await pending.finish(requestId)) };
    }
    const state = await prepare(ctx, approval.worktreeId, dir);
    const { plan, run, primary, branch, files, diff } = state;
    if (plan.reviewDigest !== approval.reviewDigest || plan.step !== approval.step) conflict("Git preview has changed");
    const objects: string[] = [];
    if (plan.step !== "author")
      for (const f of files) {
        for (const [root, expected] of [
          [primary, f.primary],
          [branch, f.experiment],
        ] as const) {
          if (!expected) continue;
          const file = await regular(root, f.path);
          if (!file || (await publish(project, file.path)) !== expected) conflict("File changed during confirmation");
          objects.push(expected);
        }
      }
    const target =
      plan.step === "merge"
        ? plan.target
        : oid(await git(run, ["commit-tree", plan.target, "-p", plan.parent, "-m", plan.message]));
    let intentId = "";
    function record(backups: string[]) {
      const data = gitIntent.parse({
        ...approval,
        base: plan.base,
        parent: plan.parent,
        target,
        ref: plan.ref,
        diff: diff.reviewDigest,
        files: plan.step === "author" ? [] : files,
        objects: [...objects, ...backups],
        primaryIndex: diff.primaryIndex,
      });
      intentId = project.commit({ requestId, type: "WorktreeGitIntent", data }).eventId;
    }
    if (plan.step === "merge") await integrate(ctx, state, dir, record);
    else {
      if ((await diffWorktree(ctx, approval.worktreeId)).reviewDigest !== diff.reviewDigest)
        conflict("Changed experiment");
      const old = plan.parent === plan.base ? "0".repeat(plan.base.length) : plan.parent;
      record([]);
      await git(run, ["update-ref", "-m", plan.message, plan.ref, target, old]);
    }
    project.commit({ requestId: randomUUID(), type: "WorktreeGitCompleted", data: { intentId } });
    return { ...approval, ref: plan.ref, commit: target };
  } finally {
    creating.delete(project);
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}

// The journal can survive a crash on either side of update-ref. Recovery
// never moves a ref and never installs an index read from an imported CAS.
async function interrupted(ctx: WorktreeContext, id: string) {
  const { project } = ctx;
  const intent = project.events.findLast(e => e.type === "WorktreeGitIntent" && e.data.worktreeId === id);
  if (!intent || project.events.some(e => e.type === "WorktreeGitCompleted" && e.data.intentId === intent.eventId))
    return;
  const data = gitIntent.parse(intent.data);
  const { primary, info } = await managedDirectory(ctx, id);
  if (info.head !== data.base) conflict("Unexpected integration base");
  const run = await createAsyncGitRunner(primary);
  const merge = data.step === "merge";
  if ((merge ? (await git(run, ["symbolic-ref", "HEAD"])).trim() : safeRef(id)) !== data.ref)
    conflict("Branch changed during recovery");
  const ref = await run(["rev-parse", "--verify", "--quiet", data.ref]);
  const head = ref.status === 0 ? oid(ref.stdout) : ref.status === 1 ? null : conflict("Cannot check branch");
  const completed = head === data.target;
  if (!completed && head !== (merge ? data.base : data.parent === data.base ? null : data.parent))
    conflict("External branch change");
  const undo: typeof data.files = [];
  const index = path.join(primary, ".git", "index"),
    lock = index + ".lock";
  const owner = marker(ctx, primary, data.reviewDigest);
  let locked = false;
  if (merge) {
    if ((await realpath(index)) !== index) conflict("Unexpected primary index location");
    const [before, after] = data.objects.slice(-2);
    const actual = await hash(index);
    try {
      if ((await realpath(lock)) !== lock || (await hash(lock)) !== after) conflict("Another Git index lock exists");
      await verifyOwnership(lock, owner);
      locked = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (actual !== (completed ? after : before) && !(completed && locked && actual === before))
      conflict("External index change");
    for (const file of data.files) {
      const now = await fingerprint(primary, file.path);
      const isBefore = now.digest === file.primary && now.executable === file.primaryExecutable;
      const isAfter = now.digest === file.experiment && now.executable === file.experimentExecutable;
      if ((completed && !isAfter) || (!isAfter && !isBefore)) conflict("External edit: " + file.path);
      if (!completed && !isBefore) undo.push(file);
    }
  }
  const patch = await git(run, ["diff", merge ? data.base : data.parent, data.target, "--"]);
  const reviewDigest = digest(canonical({ id, intent: intent.eventId, head, locked, undo, patch }));
  const plan: GitPlan = {
    worktreeId: id,
    step: data.step,
    ref: data.ref,
    base: data.base,
    parent: data.parent,
    target: data.target,
    author: intent.actor,
    message: completed ? "Complete interrupted Git operation" : "Roll back interrupted Git operation",
    patch,
    paths: undo.map(f => f.path),
    reviewDigest,
    recovery: completed ? "complete" : "rollback",
  };
  return {
    plan,
    async finish(requestId: string) {
      if (merge) {
        for (const file of undo) await replaceFile(project, primary, file, true);
        if (locked) {
          await verifyOwnership(lock, owner);
          if ((await hash(lock)) !== data.objects.at(-1)) conflict("Index lock changed");
          if (completed) await rename(lock, index);
          else await unlink(lock);
          await unlink(owner).catch(() => {});
        }
      }
      const commit = head ?? data.base;
      project.commit({
        requestId,
        type: "WorktreeGitCompleted",
        data: { intentId: intent.eventId, aborted: !completed, reviewDigest, commit },
      });
      return { ref: data.ref, commit };
    },
  };
}
