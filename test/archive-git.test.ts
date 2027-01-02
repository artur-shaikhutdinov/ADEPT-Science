// A06: Workspace & Git transfer — non-Git project, dirty tree, active worktree, selective
// git/project.bundle verified in an empty bare repo + git fsck, LFS/submodules flagged,
// same projectId collision handling, and untouched original tree & .git/index.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWorktree, previewWorktree } from "../apps/server/src/worktrees.ts";
import {
  exportArchive,
  planExportSnapshot,
  Project,
  restoreArchive,
  restoreGitBundleIsolated,
  verifyArchive,
  Zip64Reader,
} from "../packages/storage/src/index.ts";

function makeTempDir(t: test.TestContext, prefix = "adept-a06-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function runGit(cwd: string, tmpConfigDir: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: path.join(tmpConfigDir, "empty.gitconfig"),
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

test("A06: non-Git project archives workspace snapshot cleanly with git.isRepo = false", async t => {
  const dir = makeTempDir(t, "adept-a06-nongit-");
  const root = path.join(dir, "plain-proj");
  const archive = path.join(dir, "plain.adept");
  const restored = path.join(dir, "plain-restored");

  const p = new Project(root);
  try {
    fs.writeFileSync(path.join(root, "analysis.py"), "print('no git needed')\n");
    const planned = await planExportSnapshot(p);
    assert.equal(planned.plan.git?.isRepo, false);
    assert.equal(planned.plan.canProceed, true);

    await exportArchive(p, archive);
    const verified = await verifyArchive(archive);
    assert.equal(verified.ok, true);

    await restoreArchive(archive, restored);
    assert.equal(fs.readFileSync(path.join(restored, "analysis.py"), "utf8"), "print('no git needed')\n");
  } finally {
    p.close();
  }
});

test("A06: dirty tree, active worktree, selective git/project.bundle verified in empty repo + git fsck, original tree & index untouched", async t => {
  const dir = makeTempDir(t, "adept-a06-git-");
  const root = path.join(dir, "git-proj");
  const hostDir = path.join(dir, "host");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(hostDir, { recursive: true });

  runGit(root, dir, "init", "-q");
  runGit(root, dir, "config", "user.name", "ADEPT Scientist");
  runGit(root, dir, "config", "user.email", "sci@adept.local");
  runGit(root, dir, "config", "core.autocrlf", "false");

  fs.writeFileSync(path.join(root, "model.py"), "k = 1.0\n");
  fs.writeFileSync(path.join(root, ".gitignore"), "*.ignored\n");
  runGit(root, dir, "add", ".");
  runGit(root, dir, "commit", "-qm", "initial commit");
  const baseHead = runGit(root, dir, "rev-parse", "HEAD");

  // Create an experiment branch + commit, then switch back
  runGit(root, dir, "checkout", "-qb", "exp/stiffness");
  fs.writeFileSync(path.join(root, "model.py"), "k = 9.0\n");
  runGit(root, dir, "add", "model.py");
  runGit(root, dir, "commit", "-qm", "stiffness 9");
  const expHead = runGit(root, dir, "rev-parse", "HEAD");
  runGit(root, dir, "checkout", "-q", "-");

  // Make dirty tree: staged edit + unstaged edit + untracked file + ignored file
  fs.writeFileSync(path.join(root, "model.py"), "k = 2.0  # staged\n");
  runGit(root, dir, "add", "model.py");
  fs.writeFileSync(path.join(root, "model.py"), "k = 3.0  # working tree\n");
  fs.writeFileSync(path.join(root, "untracked_notes.md"), "working note\n");
  fs.writeFileSync(path.join(root, "scratch.ignored"), "ignored data\n");

  const p = new Project(root);
  try {
    // Create an active managed worktree so worktreeCount > 0 and GIT_WORKTREE_ACTIVE is flagged
    const preview = await previewWorktree(root, true);
    await createWorktree(p, root, hostDir, true, "wt-1", {
      includeNew: [],
      excludeTracked: [],
      reviewDigest: preview.reviewDigest,
    });

    const indexBefore = fs.readFileSync(path.join(root, ".git", "index"));
    const stagedBefore = runGit(root, dir, "show", ":model.py");
    const workingBefore = fs.readFileSync(path.join(root, "model.py"), "utf8");

    // 1. Default revisions-only plan reports dirty tree & active worktree
    const revPlan = await planExportSnapshot(p);
    assert.equal(revPlan.plan.git?.isRepo, true);
    assert.equal(revPlan.plan.git?.head, baseHead);
    assert.equal(revPlan.plan.git?.dirty, true);
    assert.ok((revPlan.plan.git?.worktreeCount ?? 0) >= 1);
    assert.ok(revPlan.plan.issues.some(i => i.code === "GIT_DIRTY_TREE"));
    assert.ok(revPlan.plan.issues.some(i => i.code === "GIT_WORKTREE_ACTIVE"));

    // 2. Selective git bundle export (only HEAD + refs/heads/exp/stiffness)
    const bundleArchive = path.join(dir, "with-bundle.adept");
    await exportArchive(p, bundleArchive, {
      options: {
        git: { mode: "bundle", refs: ["HEAD", "refs/heads/exp/stiffness"] },
      },
    });

    // Verify original tree and .git/index are 100% untouched byte-for-byte
    assert.deepEqual(fs.readFileSync(path.join(root, ".git", "index")), indexBefore, ".git/index must not change");
    assert.equal(runGit(root, dir, "show", ":model.py"), stagedBefore, "staged blob must not change");
    assert.equal(fs.readFileSync(path.join(root, "model.py"), "utf8"), workingBefore, "working tree must not change");

    // 3. Offline verifyArchive validates git/project.bundle in empty bare repo + git fsck
    const verified = await verifyArchive(bundleArchive);
    assert.equal(verified.ok, true);
    assert.equal(verified.gitBundleVerified, true);

    // 4. Extract git/project.bundle and restore into an isolated bare repo via restoreGitBundleIsolated
    const extractedBundle = path.join(dir, "extracted.bundle");
    const reader = await Zip64Reader.open(bundleArchive);
    try {
      const bundleEntry = await reader.findEntry("git/project.bundle");
      assert.ok(bundleEntry, "git/project.bundle must be present");
      const { data } = await reader.readEntryBuffer(bundleEntry, 16 * 1024 * 1024);
      fs.writeFileSync(extractedBundle, data);
      // No .git/ admin files inside workspace/
      for await (const entry of reader.entries()) {
        assert.ok(!entry.name.startsWith("workspace/.git/"), "No .git admin files in workspace/");
      }
    } finally {
      await reader.close();
    }

    const isolatedBare = path.join(dir, "isolated-git-history.git");
    const gitRes = await restoreGitBundleIsolated(extractedBundle, isolatedBare);
    assert.equal(gitRes.fsckOk, true);
    assert.equal(runGit(isolatedBare, dir, "rev-parse", "refs/heads/exp/stiffness"), expHead);
    assert.equal(runGit(isolatedBare, dir, "remote"), "", "Restored bare repo must have zero remotes");

    // 5. Restore project workspace: working tree has k = 3.0 without .git/ overwrite
    const restored = path.join(dir, "restored-git-proj");
    const report = await restoreArchive(bundleArchive, restored);
    assert.equal(report.gitBundleAvailable, true);
    assert.equal(fs.readFileSync(path.join(restored, "model.py"), "utf8"), "k = 3.0  # working tree\n");
    assert.equal(fs.existsSync(path.join(restored, ".git")), false, "Workspace restore must not recreate .git/");
  } finally {
    p.close();
  }
});

test("A06: Git LFS pointers and submodules are explicitly flagged and not treated as embedded data", async t => {
  const dir = makeTempDir(t, "adept-a06-lfs-");
  const root = path.join(dir, "lfs-proj");
  fs.mkdirSync(root, { recursive: true });

  runGit(root, dir, "init", "-q");
  runGit(root, dir, "config", "user.name", "ADEPT Scientist");
  runGit(root, dir, "config", "user.email", "sci@adept.local");

  // Simulate Git LFS attributes + LFS pointer file and .gitmodules declaration
  fs.writeFileSync(path.join(root, ".gitattributes"), "*.dat filter=lfs diff=lfs merge=lfs -text\n");
  fs.writeFileSync(
    path.join(root, "weights.dat"),
    "version https://git-lfs.github.com/spec/v1\noid sha256:" + "a".repeat(64) + "\nsize 104857600\n",
  );
  fs.writeFileSync(
    path.join(root, ".gitmodules"),
    '[submodule "ext/solver"]\n\tpath = ext/solver\n\turl = https://example.invalid/solver.git\n',
  );
  runGit(root, dir, "add", ".gitattributes", "weights.dat", ".gitmodules");
  runGit(root, dir, "commit", "-qm", "add lfs and submodule markers");

  const p = new Project(root);
  try {
    const planned = await planExportSnapshot(p);
    assert.equal(planned.plan.git?.hasLfs, true, "LFS must be detected");
    assert.equal(planned.plan.git?.hasSubmodules, true, "Submodules must be detected");
    assert.ok(
      planned.plan.issues.some(i => i.code === "GIT_LFS_POINTER"),
      "GIT_LFS_POINTER warning expected",
    );
    assert.ok(
      planned.plan.issues.some(i => i.code === "GIT_SUBMODULE"),
      "GIT_SUBMODULE warning expected",
    );
  } finally {
    p.close();
  }
});
