// A05: Leak-control & security policy — synthetic secret markers in logs/streams, Git history & CAS
// (never echoing raw secret value in diagnostics), skill copy restriction, trust revocation,
// non-portable permissions, exclusion of host-local/secret files, and zero background execution on open.
import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { HostServer, ProjectTrustStore } from "../apps/server/src/index.ts";
import { pinProjectSkill } from "../apps/server/src/skills.ts";
import {
  exportArchive,
  planExportSnapshot,
  Project,
  restoreArchive,
  scanTextForSecrets,
  Zip64Reader,
} from "../packages/storage/src/index.ts";

function makeTempDir(t: test.TestContext, prefix = "adept-a05-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

const SYNTH_STREAM_SECRET = "ADEPT_TEST_SECRET_STREAM_9911AABB";
const SYNTH_CAS_SECRET = "ADEPT_TEST_SECRET_CAS_7733CCDD";
const SYNTH_GIT_SECRET = "ADEPT_TEST_SECRET_GIT_5522EEFF";

test("A05: secret scanner flags synthetic secrets in streams, CAS, and Git history without ever leaking the secret value", async t => {
  const dir = makeTempDir(t, "adept-a05-secrets-");

  // 0. Direct unit check: scanTextForSecrets never includes the matched value
  const direct = scanTextForSecrets(`header\n${SYNTH_CAS_SECRET}\nfooter`, "cas:sample", true);
  assert.equal(direct.length, 1);
  assert.equal(direct[0].category, "synthetic-test-secret");
  assert.equal(direct[0].subjectId, "cas:sample");
  assert.equal(JSON.stringify(direct).includes(SYNTH_CAS_SECRET), false, "Secret value must never appear in finding");

  // 1. Secret in optional stream log (.adept/streams/...): blocks by default, diagnostic omits secret, can exclude optional stream
  const streamRoot = path.join(dir, "proj-stream");
  const pStream = new Project(streamRoot);
  try {
    const streamsDir = path.join(pStream.dir, "streams");
    fs.mkdirSync(streamsDir, { recursive: true });
    fs.writeFileSync(path.join(streamsDir, "harness-01.log"), `boot ok\ntoken=${SYNTH_STREAM_SECRET}\ndone\n`);

    const planned = await planExportSnapshot(pStream);
    assert.equal(planned.plan.canProceed, false, "Secret in included stream must block export");
    const secretIssue = planned.plan.issues.find(i => i.code === "SECRET_DETECTED");
    assert.ok(secretIssue, "SECRET_DETECTED issue expected");
    assert.equal(
      JSON.stringify(planned.plan).includes(SYNTH_STREAM_SECRET),
      false,
      "Raw secret value MUST NOT leak in TransferPlan or issues",
    );

    await assert.rejects(
      () => exportArchive(pStream, path.join(dir, "blocked-stream.adept")),
      err => {
        assert.equal(String(err).includes(SYNTH_STREAM_SECRET), false, "Raw secret must not leak in error");
        return true;
      },
    );

    // Excluding optional streams after plan review allows export cleanly without the secret stream
    const cleanArchive = path.join(dir, "clean-without-streams.adept");
    await exportArchive(pStream, cleanArchive, { options: { includeStreams: false } });
    const reader = await Zip64Reader.open(cleanArchive);
    try {
      for await (const entry of reader.entries()) {
        assert.ok(!entry.name.startsWith("project/streams/"), "Excluded streams must not be written");
      }
    } finally {
      await reader.close();
    }
  } finally {
    pStream.close();
  }

  // 2. Secret in immutable CAS evidence: blocks export permanently without rewriting evidence
  const casRoot = path.join(dir, "proj-cas");
  const pCas = new Project(casRoot);
  try {
    const targetHash = pCas.json({ note: `leak ${SYNTH_CAS_SECRET}` });
    pCas.commit({ requestId: "cas-secret", type: "TargetChanged", data: { target: targetHash } });

    const planned = await planExportSnapshot(pCas);
    assert.equal(planned.plan.canProceed, false, "Secret in immutable CAS must block export");
    assert.ok(planned.plan.issues.some(i => i.code === "SECRET_DETECTED" && i.blocking));
    assert.equal(
      JSON.stringify(planned.plan).includes(SYNTH_CAS_SECRET),
      false,
      "Raw CAS secret must never appear in plan/issues",
    );
    await assert.rejects(
      () => exportArchive(pCas, path.join(dir, "blocked-cas.adept")),
      err => {
        assert.equal(String(err).includes(SYNTH_CAS_SECRET), false);
        return true;
      },
    );
    // Evidence was NOT silently rewritten
    assert.equal(pCas.bytes(targetHash).toString("utf8").includes(SYNTH_CAS_SECRET), true);
  } finally {
    pCas.close();
  }

  // 3. Secret in old Git history blob (deleted in HEAD) when git.mode = "bundle": detected without leaking secret value
  const gitRoot = path.join(dir, "proj-git-secret");
  fs.mkdirSync(gitRoot, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: gitRoot,
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(dir, "empty.gitconfig") },
    });
  git("init", "-q");
  git("config", "user.name", "Test Author");
  git("config", "user.email", "author@example.org");
  fs.writeFileSync(path.join(gitRoot, "leaked.txt"), `old commit ${SYNTH_GIT_SECRET}\n`);
  git("add", "leaked.txt");
  git("commit", "-qm", "add old secret");
  fs.unlinkSync(path.join(gitRoot, "leaked.txt"));
  fs.writeFileSync(path.join(gitRoot, "clean.py"), "x = 1\n");
  git("add", "-A");
  git("commit", "-qm", "remove secret");

  const pGit = new Project(gitRoot);
  try {
    const bundlePlan = await planExportSnapshot(pGit, { options: { git: { mode: "bundle" } } });
    assert.equal(bundlePlan.plan.canProceed, false, "Secret in historical Git commit must block git bundle export");
    assert.ok(bundlePlan.plan.issues.some(i => i.code === "SECRET_DETECTED"));
    assert.equal(
      JSON.stringify(bundlePlan.plan).includes(SYNTH_GIT_SECRET),
      false,
      "Raw Git history secret must never leak in diagnostics",
    );
  } finally {
    pGit.close();
  }
});

test("A05: skill copy restriction, host-local exclusions, trust revocation, non-portable permissions, and zero background execution on restore/open", async t => {
  const dir = makeTempDir(t, "adept-a05-policy-");
  const hostA = path.join(dir, "host-a");
  const hostB = path.join(dir, "host-b");
  const root = path.join(dir, "project-policy");
  const archive = path.join(dir, "policy.adept");
  const restored = path.join(dir, "restored-policy");

  const p = new Project(root);
  try {
    // Create a project-local skill with copy-restricted metadata (distribution: "reference")
    const skillDir = path.join(root, ".adept", "skills", "lab-private");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "manifest.json"),
      JSON.stringify({
        schema: 1,
        skillId: "lab-private",
        title: "Private lab calibration",
        version: "1.0.0",
        inputs: ["data"],
        outputs: ["fit"],
        dependencies: [],
        permissions: ["read-inputs"],
        distribution: "reference",
      }),
    );
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "Private lab instructions.\n");
    const { listProjectSkills } = await import("../apps/server/src/skills.ts");
    const listed = await listProjectSkills(root);
    const found = listed.skills.find(s => s.skillId === "lab-private");
    assert.ok(found, "Project skill should be discovered");
    await pinProjectSkill(p, root, "pin-lab", {
      pin: { sourceId: found.sourceId, skillId: found.skillId, version: found.version, digest: found.digest },
      expectedEventId: null,
    });

    // Drop forbidden host-local / credential files in workspace & .adept to verify allowlist exclusion
    fs.writeFileSync(path.join(root, ".env"), "OPENAI_API_KEY=sk-test-excluded-12345678901234567890\n");
    fs.writeFileSync(path.join(root, "private.pem"), "-----BEGIN PRIVATE KEY-----\nMOCK\n-----END PRIVATE KEY-----\n");
    fs.writeFileSync(path.join(root, "ok-notes.md"), "# Public research notes\n");
    fs.writeFileSync(path.join(p.dir, "trust.json"), JSON.stringify({ trusted: true }));
    fs.writeFileSync(path.join(p.dir, "snapshot-head.json"), JSON.stringify({ headSeq: 1 }));

    // Mark original project trusted in Host A
    const trustA = new ProjectTrustStore(hostA);
    trustA.trust(root, p.projectId, "user", { strict: true });
    assert.equal(trustA.isTrusted(root, p.projectId), true);

    await exportArchive(p, archive);

    // Inspect archive contents: no .env, no .pem, no trust.json, no writer.sqlite, no index.sqlite, no snapshot-head.json, no skill copy
    const reader = await Zip64Reader.open(archive);
    const names: string[] = [];
    try {
      for await (const e of reader.entries()) names.push(e.name);
      const manifestEntry = await reader.findEntry("manifest.json");
      assert.ok(manifestEntry);
      const manifest = JSON.parse((await reader.readEntryBuffer(manifestEntry)).data.toString("utf8"));
      assert.equal(manifest.policy.trustTransferred, false);
      assert.equal(manifest.policy.defaultPermissionMode, "supervised");
      assert.ok(
        Array.isArray(manifest.skills) && manifest.skills.some((s: { skillId: string }) => s.skillId === "lab-private"),
      );
    } finally {
      await reader.close();
    }

    assert.ok(names.includes("workspace/ok-notes.md"));
    for (const forbidden of [
      ".env",
      "private.pem",
      "trust.json",
      "writer.sqlite",
      "index.sqlite",
      "snapshot-head.json",
      "SKILL.md",
    ]) {
      assert.equal(
        names.some(n => n.endsWith(forbidden)),
        false,
        `Forbidden/restricted file must NOT be archived: ${forbidden}`,
      );
    }

    // Zero background execution during restore & cold open!
    const spawned: string[] = [];
    for (const fn of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
      t.mock.method(childProcess, fn, (...args: unknown[]) => {
        spawned.push(`${fn}(${String(args[0])})`);
        throw new Error(`Background execution forbidden during restore/open: ${fn}`);
      });
    }
    syncBuiltinESMExports();
    try {
      const report = await restoreArchive(archive, restored);
      assert.equal(report.trusted, false);
      assert.ok(report.skillsRequiringApproval.some(s => s.skillId === "lab-private"));

      const reopened = new Project(restored);
      try {
        assert.equal(reopened.projectId, p.projectId);
      } finally {
        reopened.close();
      }
      assert.deepEqual(spawned, [], "Restore and cold open must execute ZERO child processes");
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }

    // Even opening restored project in Host A (which trusted original projectId at original root) OR clean Host B MUST NOT inherit trust!
    const serverA = new HostServer(hostA);
    try {
      const openedInA = serverA.openProject(restored);
      assert.equal(openedInA.trusted, false, "Same host must NOT transfer trust by projectId to restored directory");
    } finally {
      await serverA.close();
    }
    const serverB = new HostServer(hostB);
    try {
      const openedInB = serverB.openProject(restored);
      assert.equal(openedInB.trusted, false, "Clean host must open restored project untrusted");
    } finally {
      await serverB.close();
    }
  } finally {
    p.close();
  }
});
