// Real-kernel acceptance on disposable projects only. No user repository or network remotes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project } from "../packages/storage/src/index.ts";
import { skillCatalog, pinProjectSkill } from "../apps/server/src/skills.ts";
import { allowSkillCopy, selectSkill } from "../packages/domain/src/skill-selection.ts";
import {
  previewWorktree,
  createWorktree,
  diffWorktree,
  applyWorktree,
  restoreCheckpoint,
} from "../apps/server/src/worktrees.ts";
import { previewGit, confirmGit } from "../apps/server/src/worktree-git.ts";
import { nativeProfile, runNativeCells } from "../packages/execution/src/native-cells.ts";

const host = process.env.ADEPT_TEST_NATIVE_KERNELS;
assert.ok(host, "Provide the isolated acceptance host");
const results = new Map<string, number>();
for (const mode of ["apply", "git"]) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT experiment "));
  const root = path.join(temp, "project"),
    hostDir = path.join(temp, "host");
  fs.mkdirSync(root);
  fs.mkdirSync(hostDir);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "user.name", "Experiment author");
  git("config", "user.email", "experiment@example.invalid");
  const input = path.join(root, "stiffness");
  fs.writeFileSync(input, "1");
  git("add", "stiffness");
  git("commit", "-qm", "initial");
  const head = git("rev-parse", "HEAD");
  fs.writeFileSync(input, "4");
  fs.writeFileSync(path.join(root, "private"), "exclude this");
  const project = new Project(root);
  try {
    const ctx = { project, root, hostDir, trusted: true };
    for (const [base, distribution] of [
      [path.join(root, ".adept", "skills"), "copy-permitted"],
      [path.join(hostDir, "skills", "personal"), "reference"],
    ]) {
      const dir = path.join(base, "period");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "manifest.json"),
        JSON.stringify({
          schema: 1,
          skillId: "period",
          title: "Period",
          version: "1.0.0",
          inputs: ["stiffness"],
          outputs: ["period"],
          dependencies: [],
          permissions: ["read-inputs"],
          distribution,
        }),
      );
      fs.writeFileSync(path.join(dir, "SKILL.md"), "Calculate the period of a unit mass harmonic oscillator.");
    }
    const { skills } = await skillCatalog(root, { hostDir, projectId: project.projectId });
    const policy = { priority: ["project", "personal"], allowCopy: true };
    const candidates = skills.filter(s => s.skillId === "period");
    assert.equal(candidates.length, 2);
    for (const revision of candidates) {
      const { sourceId, skillId, version, digest } = revision;
      assert.equal(allowSkillCopy(revision, policy, { sourceId, skillId, version, digest }), sourceId === "project");
    }
    const chosen = selectSkill("period", skills, policy);
    assert.ok("revision" in chosen && chosen.revision);
    const { sourceId, skillId, version, digest } = chosen.revision;
    assert.equal(sourceId, "project");
    await pinProjectSkill(
      project,
      root,
      randomUUID(),
      { pin: { sourceId, skillId, version, digest }, expectedEventId: null },
      hostDir,
    );
    const { reviewDigest } = await previewWorktree(root, true);
    const branch = () =>
      createWorktree(project, root, hostDir, true, randomUUID(), { reviewDigest, includeNew: [], excludeTracked: [] });
    const a = await branch(),
      b = await branch();
    assert.equal(a.snapshot, b.snapshot);
    assert.notEqual(a.worktreeId, b.worktreeId);
    for (const [engine, item] of [
      ["r", a],
      ["julia", b],
    ] as const) {
      const dir = path.join(hostDir, "worktrees", item.worktreeId);
      assert.equal(fs.existsSync(path.join(dir, "private")), false);
      const file = path.join(dir, "stiffness");
      assert.equal(fs.readFileSync(file, "utf8"), "4");
      fs.writeFileSync(file, "9");
      if (!results.has(engine)) {
        const { source, profile, program } = await nativeProfile(
          host,
          engine,
          process.env[engine === "r" ? "ADEPT_TEST_R_ID" : "ADEPT_TEST_JULIA_ID"],
        );
        const k = Number(fs.readFileSync(file, "utf8"));
        assert.equal(k, 9);
        const cell = engine === "r" ? 'sprintf("%.15f",2*pi/sqrt(' + k + "))" : "2*pi/sqrt(" + k + ")";
        const { rows } = await runNativeCells(hostDir, engine, source, profile, program, [cell]);
        assert.equal(rows[0].status, "ok");
        const text = rows[0].outputs.flatMap(o => ("data" in o ? [String(o.data["text/plain"])] : [])).join("");
        const period = Number(text.match(/\d+\.\d+/)?.[0]);
        assert.ok(Math.abs(period - (2 * Math.PI) / 3) < 1e-12, text);
        results.set(engine, period);
        console.log({ engine, period, version: profile.version, plan: profile.planDigest });
      }
    }
    assert.ok(Math.abs(results.get("r")! - results.get("julia")!) < 1e-12);
    const { worktreeId } = mode === "apply" ? a : b;
    assert.equal(fs.readFileSync(input, "utf8"), "4");
    if (mode === "apply") {
      const diff = await diffWorktree(ctx, worktreeId);
      const { checkpointId } = await applyWorktree(
        ctx,
        { worktreeId, reviewDigest: diff.reviewDigest, paths: ["stiffness"] },
        randomUUID(),
      );
      assert.equal(fs.readFileSync(input, "utf8"), "9");
      assert.equal(git("rev-parse", "HEAD"), head);
      await restoreCheckpoint(ctx, checkpointId, randomUUID());
      assert.equal(fs.readFileSync(input, "utf8"), "4");
    } else {
      for (const expected of ["author", "experiment", "merge"]) {
        const { step, reviewDigest } = await previewGit(ctx, worktreeId);
        assert.equal(step, expected);
        const receipt = await confirmGit(ctx, { worktreeId, step, reviewDigest }, randomUUID());
        assert.equal(git("show", receipt.commit + ":stiffness"), step === "author" ? "4" : "9");
      }
      assert.equal(git("show", "HEAD:stiffness"), "9");
    }
    assert.equal(fs.readFileSync(path.join(root, "private"), "utf8"), "exclude this");
    project.assertHealthy();
    console.log({ mode, verified: true });
  } finally {
    project.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}
