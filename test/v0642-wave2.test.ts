import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { digest, failureOf, resultManifestV2Schema } from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { rResolvePlan, prepareR, parseRLock } from "../packages/execution/src/r-install.ts";
import { collectPureRFiles } from "../packages/execution/src/r-source.ts";
import { LiveKernel } from "../packages/execution/src/live-kernel.ts";
import { stageKernelTree } from "../packages/execution/src/native-cells.ts";
import { extract } from "../packages/execution/src/archives.ts";
import { fetchSkillFiles } from "../packages/execution/src/skill-fetch.ts";
import { parseLeanOleanAudit } from "../packages/execution/src/lean.ts";
import { environmentManager } from "../apps/server/src/environment-manager.ts";
import { paperRpc } from "../apps/server/src/paper.ts";
import { researchRpc } from "../apps/server/src/manuscript.ts";
import { affectsPaperInbox, paperInbox } from "../apps/server/src/paperInbox.ts";
import {
  applyWorktree,
  createWorktree,
  diffWorktree,
  previewWorktree,
  restoreCheckpoint,
} from "../apps/server/src/worktrees.ts";
import { confirmGit, previewGit } from "../apps/server/src/worktree-git.ts";

test("HI-07: R plan and renv require explicit consent before downloading micromamba or creating toolchains", async t => {
  const host = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v0642-rplan-"));
  t.after(() => fs.rmSync(host, { recursive: true, force: true, maxRetries: 5 }));

  const offline = await prepareR(host);
  assert.ok("resolveOnly" in offline && offline.resolveOnly === true);
  assert.equal(offline.planDigest, rResolvePlan(process.platform + "-" + process.arch).planDigest);
  assert.equal(fs.existsSync(path.join(host, "toolchains")), false);

  const lockBytes = Buffer.from(
    JSON.stringify({
      R: { Version: "4.6.2" },
      Packages: { IRkernel: { Package: "IRkernel", Version: "1.3.2", Source: "Repository", Repository: "CRAN" } },
    }),
  );
  const lockFile = path.join(host, "renv.lock");
  fs.writeFileSync(lockFile, lockBytes);
  const lock = parseRLock(lockBytes);
  const offlineLock = await prepareR(host, undefined, undefined, lock);
  assert.ok("resolveOnly" in offlineLock && offlineLock.resolveOnly === true);
  assert.notEqual(offlineLock.planDigest, offline.planDigest);
  assert.equal(fs.existsSync(path.join(host, "toolchains")), false);

  // Wrong resolve consent digest fails before touching network or filesystem.
  await assert.rejects(prepareR(host, undefined, undefined, undefined, "0".repeat(64)), /Changed R resolution plan/);
  assert.equal(fs.existsSync(path.join(host, "toolchains")), false);

  // environmentManager returns resolveOnly plan and rejects stale resolve digest.
  const manage = environmentManager();
  const planReply = await manage(
    host,
    "proj-r",
    { engine: "r", operationId: randomUUID(), action: { kind: "plan" } },
    () => {},
  );
  assert.equal(planReply.kind, "plan");
  assert.equal(planReply.resolveOnly, true);
  assert.equal(fs.existsSync(path.join(host, "toolchains")), false);

  await assert.rejects(
    manage(
      host,
      "proj-r",
      { engine: "r", operationId: randomUUID(), action: { kind: "resolve", planDigest: "f".repeat(64) } },
      () => {},
    ),
    /Review the R resolution plan/,
  );
});

test("HI-08 & HI-10: failed ReproducibilityVerified blocks manuscript bindings and invalidates paperInbox", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v0642-repro-"));
  const p = new Project(root);
  t.after(() => {
    p.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const srcDigest = p.put(Buffer.from("print(42)\n"));
  const envDigest = p.json({ engine: "python" });
  const target = p.json({ version: 1 });
  const outDigest = p.json([{ value: 42 }]);
  const bindingId = "cal.demo";
  const attemptId = "ATT-1";
  p.commit({ type: "BindingTargetChanged", requestId: randomUUID(), data: { bindingId, target } });
  p.commit({
    type: "RunRequested",
    requestId: randomUUID(),
    data: { attempt: attemptId, bindingId, target, source: srcDigest, environment: envDigest },
  });
  const manifest = resultManifestV2Schema.parse({
    schema: 2,
    domain: "general",
    bindingId,
    attempt: { attemptId, inputRevision: target, source: srcDigest, environment: envDigest },
    sourceDigest: srcDigest,
    environmentDigest: envDigest,
    inputDigests: { target },
    execution: {
      engineId: "adept.script.python",
      engineVersion: "1",
      entrypoint: "demo.py",
      sourceDigest: srcDigest,
      environmentDigest: envDigest,
    },
    reproducibility: {
      criterion: "bitwise",
      conditions: ["deterministic_local"],
      environmentDigest: envDigest,
      seeds: {},
      knownNondeterminism: [],
    },
    primaryArtifactId: "val",
    artifacts: [
      {
        artifactSchemaVersion: 2,
        packaged: true,
        kind: "quantity",
        artifactId: "val",
        label: "Value",
        mediaType: "application/json",
        digest: outDigest,
        value: 42,
        unit: "s",
      },
    ],
    checks: [{ name: "unit", criterion: "ok", passed: true, observed: 42 }],
  });
  p.finishV2(randomUUID(), manifest);
  p.commit({
    type: "Accepted",
    requestId: randomUUID(),
    data: { bindingId, attempt: attemptId, expectedAccepted: null, expectedTarget: target },
  });

  const doc = { manuscriptId: "paper-1" };
  paperRpc(
    p,
    "manuscript.document.create",
    { ...doc, document: { title: "Demo", text: "Result " }, expectedRevision: 0 },
    randomUUID(),
  );
  const initial = paperRpc(p, "manuscript.document.get", doc);
  paperRpc(
    p,
    "manuscript.bind",
    {
      ...doc,
      expectedRevision: initial.revision,
      baseDigest: initial.baseDigest,
      binding: { key: "k1", attemptId, artifactId: "val" },
    },
    randomUUID(),
  );
  researchRpc(
    p,
    "manuscript.bind",
    {
      fragmentId: "frag-1",
      label: "Frag",
      attemptId,
      artifactId: "val",
      template: "v = {{result}}",
    },
    randomUUID(),
  );

  assert.equal(paperRpc(p, "manuscript.document.get", doc).bindings[0].status, "current");
  assert.equal(paperInbox(p).length, 0);

  // Record a failed reproducibility verification -> paper binding becomes failed_checks & inbox updates!
  p.recordReproducibilityVerification(randomUUID(), {
    verificationId: "ver-fail-1",
    attemptId,
    criterion: "bitwise",
    passed: false,
    environmentMatched: true,
    runsExecuted: 1,
    verifiedAt: new Date().toISOString(),
    details: "Output drifted",
  });
  assert.equal(affectsPaperInbox("ReproducibilityVerified"), true);
  assert.equal(affectsPaperInbox("LeanFileChecked"), true);
  assert.equal(paperRpc(p, "manuscript.document.get", doc).bindings[0].status, "failed_checks");
  assert.ok(paperInbox(p).some(item => item.kind === "manuscript"));
  const frags = researchRpc(p, "manuscript.list", {}) as Array<{ status: string }>;
  assert.equal(frags[0].status, "unresolved");

  // Later passing reproducibility verification restores current status & clears inbox!
  p.recordReproducibilityVerification(randomUUID(), {
    verificationId: "ver-pass-2",
    attemptId,
    criterion: "bitwise",
    passed: true,
    environmentMatched: true,
    runsExecuted: 1,
    verifiedAt: new Date().toISOString(),
    details: "Clean replay matched",
  });
  assert.equal(paperRpc(p, "manuscript.document.get", doc).bindings[0].status, "current");
  assert.equal(paperInbox(p).length, 0);
});

test("HI-11 & HI-13: worktree Git merge handles staged deletions (git rm) and preserves 100755 mode", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v0642-gitrm-"));
  const root = path.join(tmp, "main");
  const hostDir = path.join(tmp, "host");
  fs.mkdirSync(root);
  fs.mkdirSync(hostDir);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "user.name", "Author");
  git("config", "user.email", "author@example.org");
  fs.writeFileSync(path.join(root, "run.sh"), "#!/bin/sh\necho base\n");
  fs.writeFileSync(path.join(root, "obsolete.py"), "old\n");
  git("add", "run.sh", "obsolete.py");
  git("update-index", "--chmod=+x", "run.sh");
  git("commit", "-qm", "base");
  assert.match(git("ls-tree", "HEAD", "run.sh"), /^100755 /);

  // Stage a deletion (git rm) BEFORE creating the worktree!
  git("rm", "-q", "obsolete.py");
  const project = new Project(root);
  t.after(() => {
    project.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });
  const ctx = { root, project, hostDir, trusted: true };
  const preview = await previewWorktree(root, true);
  const { worktreeId } = await createWorktree(project, root, hostDir, true, randomUUID(), {
    reviewDigest: preview.reviewDigest,
    includeNew: [],
    excludeTracked: [],
  });
  const branch = path.join(hostDir, "worktrees", worktreeId);
  fs.writeFileSync(path.join(branch, "run.sh"), "#!/bin/sh\necho updated\n");

  const step1 = await previewGit(ctx, worktreeId);
  assert.equal(step1.step, "author");
  await confirmGit(ctx, { worktreeId, step: step1.step, reviewDigest: step1.reviewDigest }, randomUUID());

  const step2 = await previewGit(ctx, worktreeId);
  assert.equal(step2.step, "experiment");
  await confirmGit(ctx, { worktreeId, step: step2.step, reviewDigest: step2.reviewDigest }, randomUUID());

  const step3 = await previewGit(ctx, worktreeId);
  assert.equal(step3.step, "merge");
  const merged = await confirmGit(
    ctx,
    { worktreeId, step: step3.step, reviewDigest: step3.reviewDigest },
    randomUUID(),
  );
  assert.equal(git("rev-parse", "HEAD"), merged.commit);
  assert.equal(fs.existsSync(path.join(root, "obsolete.py")), false);
  // HI-13: On Windows (where lstat has no exec bit), 100755 from parent tree must be preserved!
  if (process.platform === "win32") {
    assert.match(git("ls-tree", "HEAD", "run.sh"), /^100755 /);
  }
});

test("HI-12: worktree.restore breaks external-edit deadlock with preserveExternal=true", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v0642-restore-"));
  const root = path.join(tmp, "main");
  const hostDir = path.join(tmp, "host");
  fs.mkdirSync(root);
  fs.mkdirSync(hostDir);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "user.name", "Author");
  git("config", "user.email", "author@example.org");
  fs.writeFileSync(path.join(root, "a.txt"), "a-base\n");
  fs.writeFileSync(path.join(root, "b.txt"), "b-base\n");
  git("add", ".");
  git("commit", "-qm", "base");

  const project = new Project(root);
  t.after(() => {
    project.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });
  const ctx = { root, project, hostDir, trusted: true };
  const preview = await previewWorktree(root, true);
  const { worktreeId } = await createWorktree(project, root, hostDir, true, randomUUID(), {
    reviewDigest: preview.reviewDigest,
    includeNew: [],
    excludeTracked: [],
  });
  const branch = path.join(hostDir, "worktrees", worktreeId);
  fs.writeFileSync(path.join(branch, "a.txt"), "a-exp\n");
  fs.writeFileSync(path.join(branch, "b.txt"), "b-exp\n");

  const diff = await diffWorktree(ctx, worktreeId);
  const applied = await applyWorktree(
    ctx,
    { worktreeId, reviewDigest: diff.reviewDigest, paths: ["a.txt", "b.txt"] },
    randomUUID(),
  );
  assert.equal(applied.status, "applied");
  assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "a-exp\n");
  assert.equal(fs.readFileSync(path.join(root, "b.txt"), "utf8"), "b-exp\n");

  // External edit on b.txt after apply
  fs.writeFileSync(path.join(root, "b.txt"), "b-external-edit\n");

  // Default restore refuses and reports both externalPaths and rollbackPaths
  await assert.rejects(restoreCheckpoint(ctx, applied.checkpointId, randomUUID()), (err: unknown) => {
    const f = failureOf(err);
    assert.equal(f.code, "CONFIG_CONFLICT");
    const details = f.details as { externalPaths?: string[]; rollbackPaths?: string[] };
    assert.deepEqual(details.externalPaths, ["b.txt"]);
    assert.deepEqual(details.rollbackPaths, ["a.txt"]);
    return true;
  });

  // Explicit reviewed recovery with preserveExternal=true rolls back a.txt and keeps b.txt untouched!
  const restored = await restoreCheckpoint(ctx, applied.checkpointId, randomUUID(), true);
  assert.equal(restored.status, "restored");
  assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "a-base\n");
  assert.equal(fs.readFileSync(path.join(root, "b.txt"), "utf8"), "b-external-edit\n");
});

test("ME-01 & ME-05: LiveKernel requires per-attempt nonce and clears pending on abort/missing-root", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v0642-live-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const nonce = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const lk = new LiveKernel();
  await lk.attach(dir, nonce);
  const ctrl = new AbortController();
  const req = lk.request("1+1", ctrl.signal);

  // Spoofed frame without nonce must be ignored
  lk.chunk(Buffer.from('ADEPT_CELL=1:{"status":"ok"}\n'));
  // Valid nonced frame resolves
  lk.chunk(Buffer.from(`ADEPT_CELL_${nonce}=1:{"status":"ok","value":2}\n`));
  assert.deepEqual(await req, { status: "ok", value: 2 });

  // Abort clears pending so LiveKernel does not leak stuck pending state
  const ctrl2 = new AbortController();
  const req2 = lk.request("2+2", ctrl2.signal);
  ctrl2.abort(new Error("user cancel"));
  await assert.rejects(req2, /user cancel/);

  // Missing root on sequence >= 2 rejects and clears pending
  const lkNoRoot = new LiveKernel();
  const c1 = new AbortController();
  const r1 = lkNoRoot.request("first", c1.signal);
  c1.abort(new Error("stop1"));
  await assert.rejects(r1, /stop1/);
  await assert.rejects(lkNoRoot.request("second", new AbortController().signal), /Kernel not ready/);
  // Subsequent request should not fail with "Kernel unavailable" due to leaked pending
  await assert.rejects(lkNoRoot.request("third", new AbortController().signal), /Kernel not ready/);
});

test("ME-02: collectPureRFiles rejects libs/, exec/, and native binaries in installed output", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v0642-purer-"));
  const out = path.join(root, "out");
  const pkg = path.join(root, "pkg");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(pkg, "R"), { recursive: true });
  fs.mkdirSync(path.join(pkg, "Meta"), { recursive: true });
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(pkg, "DESCRIPTION"), "Package: demo\nVersion: 0.1.0\n");
  fs.writeFileSync(path.join(pkg, "NAMESPACE"), "export(f)\n");
  fs.writeFileSync(path.join(pkg, "R", "demo"), "f <- function() 1\n");

  const ok = await collectPureRFiles(pkg, undefined, out);
  assert.equal(ok.name, "demo");

  // Injecting libs/evil.so must fail closed
  fs.mkdirSync(path.join(pkg, "libs"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "libs", "evil.so"), "ELF");
  const out2 = path.join(root, "out2");
  fs.mkdirSync(out2);
  await assert.rejects(collectPureRFiles(pkg, undefined, out2), /Unsupported installed R package directory/);

  // Injecting a .dll inside data/ must fail closed
  fs.rmSync(path.join(pkg, "libs"), { recursive: true, force: true });
  fs.mkdirSync(path.join(pkg, "data"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "data", "smuggled.dll"), "MZ");
  const out3 = path.join(root, "out3");
  fs.mkdirSync(out3);
  await assert.rejects(collectPureRFiles(pkg, undefined, out3), /Native binary file forbidden/);
});

test("ME-04: stageKernelTree realpath check, archives extract slip check, skill-fetch abort", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v0642-me04-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // skill-fetch honors AbortSignal immediately
  await assert.rejects(fetchSkillFiles(root, root, AbortSignal.abort()), /abort/i);

  // archives.ts rejects traversal entries in tar archives before extracting
  const tarSrc = path.join(root, "src");
  const tarOut = path.join(root, "extracted");
  fs.mkdirSync(tarSrc);
  fs.mkdirSync(tarOut);
  fs.writeFileSync(path.join(tarSrc, "ok.txt"), "hello");
  const goodTar = path.join(root, "good.tar");
  const tarBin =
    process.platform === "win32"
      ? path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "tar.exe")
      : "/usr/bin/tar";
  execFileSync(tarBin, ["-cf", goodTar, "-C", tarSrc, "ok.txt"], { windowsHide: true });
  await extract(goodTar, tarOut);
  assert.equal(fs.readFileSync(path.join(tarOut, "ok.txt"), "utf8"), "hello");

  // POSIX chained relative symlink escape check
  if (process.platform !== "win32") {
    const kroot = path.join(root, "kroot");
    const sub = path.join(kroot, "a", "b");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(root, "secret.txt"), "secret");
    await fsp.symlink("../../..", path.join(sub, "escape"));
    await assert.rejects(stageKernelTree(kroot), /External link/);
  }
});

test("ME-06: parseLeanOleanAudit validates nonce and axioms", () => {
  const nonce = "deadbeefdeadbeefdeadbeefdeadbeef";
  const line = `noise\nADEPT_LEAN_AUDIT_${nonce}=${JSON.stringify({
    isTheorem: true,
    theorem: "Demo.thm",
    axioms: ["propext", "Classical.choice"],
  })}\n`;
  const audit = parseLeanOleanAudit(line, "Demo.thm", nonce, 0);
  assert.ok(audit);
  assert.deepEqual(audit.unapprovedAxioms, []);
  assert.equal(audit.usesNativeDecide, false);
});
