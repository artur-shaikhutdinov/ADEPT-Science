import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { Project } from "../packages/storage/src/index.ts";
import { moveSnapshot } from "../apps/server/src/data.ts";
import { checkpoints, removeWorktree } from "../apps/server/src/worktrees.ts";
import { diffWorktree, applyWorktree, restoreCheckpoint } from "../apps/server/src/worktrees.ts";
import { previewWorktree, createWorktree, worktrees } from "../apps/server/src/worktrees.ts";

test("two controlled worktrees share a reviewed snapshot and preserve the author's index", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT ветви "));
  const root = path.join(tmp, "root");
  const host = path.join(tmp, "host");
  fs.mkdirSync(root);
  fs.mkdirSync(host);
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      windowsHide: true,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmp, "empty.gitconfig") },
    }).trim();
  const put = (name: string, contents: string) => fs.writeFileSync(path.join(root, name), contents);
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  put("model.py", "base");
  put("notes.md", "original");
  put("obsolete", "gone");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  put("model.py", "staged");
  git("add", "model.py");
  put("model.py", "author");
  put("notes.md", "private");
  put("данные 1.csv", "42");
  put("unselected", "private");
  fs.unlinkSync(path.join(root, "obsolete"));
  const p = new Project(root);
  try {
    const index = () => fs.readFileSync(path.join(root, ".git", "index"));
    const before = index();
    await assert.rejects(previewWorktree(root, false), /trusted/);
    const defaults = await previewWorktree(root, true);
    assert.equal(defaults.changes.find(f => f.path === "данные 1.csv")?.selected, false);
    const includeNew = ["данные 1.csv"],
      excludeTracked = ["notes.md"];
    const { reviewDigest } = await previewWorktree(root, true, includeNew, excludeTracked);
    const selection = { includeNew, excludeTracked, reviewDigest };
    const create = (id: string) => createWorktree(p, root, host, true, id, selection);
    put("model.py", "external");
    await assert.rejects(create("invalid"), /changed/);
    assert.equal(worktrees(p).size, 0);
    put("model.py", "author");
    const first = await create("a");
    assert.deepEqual(await create("a"), first);
    const second = await create("b");
    assert.equal(first.snapshot, second.snapshot);
    assert.notEqual(first.worktreeId, second.worktreeId);
    for (const item of [first, second]) {
      const dir = path.join(host, "worktrees", item.worktreeId);
      const read = (name: string) => fs.readFileSync(path.join(dir, name), "utf8");
      assert.equal(read("model.py"), "author");
      assert.equal(read("данные 1.csv"), "42");
      assert.equal(read("notes.md"), "original");
      assert.equal(fs.existsSync(path.join(dir, "obsolete")), false);
      assert.equal(fs.existsSync(path.join(dir, "unselected")), false);
    }
    assert.deepEqual(index(), before);
    assert.equal(git("show", ":model.py"), "staged");
    assert.equal(fs.readFileSync(path.join(root, "model.py"), "utf8"), "author");
    const ctx = { project: p, root, hostDir: host, trusted: true };
    const inspect = () => diffWorktree(ctx, first.worktreeId);
    assert.deepEqual((await inspect()).files, []);
    const experimentFile = path.join(host, "worktrees", first.worktreeId, "model.py");
    put("model.py", "edited\r\nsame\r\nauthor");
    fs.writeFileSync(experimentFile, "agent\r\nsame\r\nnew");
    const review = await inspect();
    assert.equal(review.files[0].hunks?.length, 2);
    const selected = {
      worktreeId: first.worktreeId,
      reviewDigest: review.reviewDigest,
      paths: ["model.py"],
      choices: [{ path: "model.py", resolveConflict: true as const, hunks: [1] }],
    };
    await assert.rejects(
      applyWorktree(ctx, { ...selected, choices: [{ path: "model.py", hunks: [1] }] }, "unsafe"),
      /Unresolved/,
    );
    const receipt = await applyWorktree(ctx, selected, "partial");
    assert.equal(fs.readFileSync(path.join(root, "model.py"), "utf8"), "edited\r\nsame\r\nnew");
    assert.deepEqual(await applyWorktree(ctx, selected, "partial"), receipt);
    await restoreCheckpoint(ctx, receipt.checkpointId, "undo-partial");
    assert.equal(fs.readFileSync(path.join(root, "model.py"), "utf8"), "edited\r\nsame\r\nauthor");
    put("model.py", "author");
    fs.writeFileSync(path.join(host, "worktrees", first.worktreeId, "model.py"), "experiment");
    fs.writeFileSync(path.join(host, "worktrees", first.worktreeId, "analysis.py"), "new");
    assert.deepEqual(
      (await inspect()).files.map(f => f.state),
      ["ready", "ready"],
    );
    put("model.py", "external");
    assert.deepEqual(
      (await inspect()).files.map(f => [f.path, f.state]),
      [
        ["analysis.py", "ready"],
        ["model.py", "conflict"],
      ],
    );
    assert.deepEqual((await diffWorktree(ctx, second.worktreeId)).files, []);
    const selectionForApply = {
      worktreeId: first.worktreeId,
      reviewDigest: (await inspect()).reviewDigest,
      paths: ["analysis.py", "model.py"],
    };
    await assert.rejects(applyWorktree(ctx, selectionForApply, "conflict"), /Unresolved/);
    assert.ok(!fs.existsSync(path.join(root, "analysis.py")));
    put("model.py", "author");
    await assert.rejects(applyWorktree(ctx, selectionForApply, "outdated"), /comparison changed/);
    selectionForApply.reviewDigest = (await inspect()).reviewDigest;
    const applied = await applyWorktree(ctx, selectionForApply, "apply");
    assert.deepEqual(await applyWorktree(ctx, selectionForApply, "apply"), applied);
    assert.equal(fs.readFileSync(path.join(root, "analysis.py"), "utf8"), "new");
    assert.equal(fs.readFileSync(path.join(root, "model.py"), "utf8"), "experiment");
    put("model.py", "later edit");
    await assert.rejects(restoreCheckpoint(ctx, applied.checkpointId, "blocked"), /External edit/);
    assert.ok(fs.existsSync(path.join(root, "analysis.py")));
    put("model.py", "experiment");
    const restoredReceipt = await restoreCheckpoint(ctx, applied.checkpointId, "restore");
    assert.deepEqual(await restoreCheckpoint(ctx, applied.checkpointId, "restore"), restoredReceipt);
    assert.ok(!fs.existsSync(path.join(root, "analysis.py")));
    assert.equal(fs.readFileSync(path.join(root, "model.py"), "utf8"), "author");
    assert.deepEqual(index(), before);
    p.verify();
    const exported = path.join(tmp, "transfer");
    const restored = path.join(tmp, "restored");
    await moveSnapshot(p.dir, exported, p);
    await moveSnapshot(exported, restored);
    const copy = new Project(restored);
    try {
      assert.equal(copy.verify().sequence, p.events.length);
      assert.equal(worktrees(copy).get(first.worktreeId)?.snapshot, first.snapshot);
      const state = JSON.parse(copy.bytes(first.snapshot).toString("utf8"));
      assert.equal(
        copy.bytes(state.changes.find((f: { path: string }) => f.path === "данные 1.csv").digest).toString("utf8"),
        "42",
      );
      assert.ok(!JSON.stringify(state).includes("notes.md"));
    } finally {
      copy.close();
    }
    // Simulate an external edit after the durable intent, as the two files are being transferred.
    const unsubscribe = p.onCommit(e => {
      if (e.type === "WorktreeApplyRequested") put("model.py", "outside");
    });
    await assert.rejects(applyWorktree(ctx, selectionForApply, "interrupted"), /Inspect checkpoint/);
    unsubscribe();
    assert.equal(fs.readFileSync(path.join(root, "analysis.py"), "utf8"), "new");
    assert.equal(fs.readFileSync(path.join(root, "model.py"), "utf8"), "outside");
  } finally {
    p.close();
  }
  const reopened = new Project(root);
  try {
    reopened.assertHealthy();
    assert.equal(worktrees(reopened).size, 2);
    const pending = checkpoints(reopened)[0];
    assert.equal(pending.status, "pending");
    const ctx = { project: reopened, root, hostDir: host, trusted: true };
    await assert.rejects(restoreCheckpoint(ctx, pending.checkpointId, "conflicting-restore"), /External edit/);
    put("model.py", "author");
    await restoreCheckpoint(ctx, pending.checkpointId, "confirmed-restore");
    assert.equal(checkpoints(reopened)[0].status, "restored");
    assert.ok(!fs.existsSync(path.join(root, "analysis.py")));
    const dirty = Array.from(worktrees(reopened).values())[0];
    await assert.rejects(
      removeWorktree(ctx, { worktreeId: dirty.worktreeId, snapshot: dirty.snapshot }, "dirty"),
      /unsaved/,
    );
    const preview = await previewWorktree(root, true);
    const excludeTracked = preview.changes.filter(c => c.status !== "??").map(c => c.path);
    const clean = await previewWorktree(root, true, [], excludeTracked);
    const { worktreeId, snapshot } = await createWorktree(reopened, root, host, true, "clean", {
      includeNew: [],
      excludeTracked,
      reviewDigest: clean.reviewDigest,
    });
    const target = { worktreeId, snapshot };
    const dir = path.join(host, "worktrees", worktreeId);
    fs.appendFileSync(path.join(root, ".git", "info", "exclude"), "\nignored.tmp\n");
    const ignored = path.join(dir, "ignored.tmp");
    fs.writeFileSync(ignored, "private");
    await assert.rejects(removeWorktree(ctx, target, "ignored"), /ignored/);
    assert.equal(fs.readFileSync(ignored, "utf8"), "private");
    fs.unlinkSync(ignored);
    await assert.rejects(removeWorktree(ctx, { ...target, snapshot: "0".repeat(64) }, "wrong"), /snapshot/);
    const receipt = await removeWorktree(ctx, target, "remove");
    assert.deepEqual(await removeWorktree(ctx, target, "remove"), receipt);
    assert.equal(worktrees(reopened).get(worktreeId)?.status, "removed");
    assert.equal(fs.existsSync(dir), false);
    assert.equal(git("rev-parse", "refs/heads/adept/" + worktreeId), clean.head);
    assert.ok(reopened.verify().ok);
  } finally {
    reopened.close();
  }
});
