import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Project } from "../packages/storage/src/index.ts";
import { inWorktree, createWorktree, previewWorktree } from "../apps/server/src/worktrees.ts";
import { previewGit, confirmGit } from "../apps/server/src/worktree-git.ts";

test("Git integration records author and experiment separately, preserving excluded and staged edits", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept git "));
  const root = path.join(tmp, "main"),
    hostDir = path.join(tmp, "host");
  fs.mkdirSync(root);
  fs.mkdirSync(hostDir);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "user.name", "Author");
  git("config", "user.email", "author@example.org");
  const write = (name: string, s: string) => fs.writeFileSync(path.join(root, name), s);
  write("model.py", "base");
  write("notes", "base");
  write("obsolete", "remove");
  git("add", ".");
  git("commit", "-qm", "base");
  const head = git("rev-parse", "HEAD");
  write("notes", "staged");
  git("add", "notes");
  write("notes", "private");
  write("model.py", "author");
  write("data.csv", "1");
  fs.unlinkSync(path.join(root, "obsolete"));
  const project = new Project(root);
  t.after(() => {
    project.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });
  const ctx = { root, project, hostDir, trusted: true };
  const { reviewDigest } = await previewWorktree(root, true, ["data.csv"], ["notes"]);
  const { worktreeId } = await createWorktree(project, root, hostDir, true, randomUUID(), {
    reviewDigest,
    includeNew: ["data.csv"],
    excludeTracked: ["notes"],
  });
  const branch = path.join(hostDir, "worktrees", worktreeId);
  const change = (s: string) => fs.writeFileSync(path.join(branch, "model.py"), s);
  change("optimized");
  fs.writeFileSync(path.join(branch, "analysis.py"), "analysis");
  const author = await previewGit(ctx, worktreeId);
  assert.equal(author.step, "author");
  assert.match(author.patch, /\+author/);
  assert.doesNotMatch(author.patch, /optimized|notes/);
  const approve = async ({ step, reviewDigest }: typeof author) => {
    const requestId = randomUUID();
    const op = () => confirmGit(ctx, { worktreeId, step, reviewDigest }, requestId);
    const receipt = await op();
    assert.deepEqual(await op(), receipt);
    return receipt;
  };
  const a = await approve(author);
  assert.equal(git("show", a.commit + ":model.py"), "author");
  const experiment = await previewGit(ctx, worktreeId);
  assert.equal(experiment.step, "experiment");
  assert.match(experiment.patch, /-author/);
  change("changed");
  await assert.rejects(approve(experiment), /changed/);
  change("optimized");
  const b = await approve(experiment);
  assert.equal(git("show", b.commit + ":model.py"), "optimized");
  assert.equal(git("rev-parse", b.commit + "^"), a.commit);
  assert.equal(git("rev-parse", "HEAD"), head);
  const merge = await previewGit(ctx, worktreeId);
  assert.equal(merge.step, "merge");
  const original = project.commit.bind(project);
  const interrupted = t.mock.method(project, "commit", (input: Parameters<typeof project.commit>[0]) => {
    if (input.type === "WorktreeGitCompleted") throw Error("simulated crash");
    return original(input);
  });
  await assert.rejects(approve(merge), /simulated crash/);
  interrupted.mock.restore();
  await assert.rejects(
    inWorktree(ctx, worktreeId, async () => {}),
    /needs recovery/,
  );
  const lock = path.join(root, ".git", "index.lock");
  fs.copyFileSync(path.join(root, ".git", "index"), lock);
  await assert.rejects(previewGit(ctx, worktreeId), /Another Git index lock/);
  assert.ok(fs.existsSync(lock));
  fs.unlinkSync(lock);
  const recovery = await previewGit(ctx, worktreeId);
  assert.equal(recovery.recovery, "complete");
  await approve(recovery);
  assert.equal(git("rev-parse", "HEAD"), b.commit);
  assert.equal(git("show", ":notes"), "staged");
  assert.equal(fs.readFileSync(path.join(root, "notes"), "utf8"), "private");
  assert.equal(git("diff", "--cached", "--name-only"), "notes");
  assert.equal(git("diff", "--name-only"), "notes");
  assert.equal(fs.readFileSync(path.join(root, "analysis.py"), "utf8"), "analysis");
  project.verify();
});
