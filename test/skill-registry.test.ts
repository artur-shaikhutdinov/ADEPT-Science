// @story US-111
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listProjectSkills, pinProjectSkill } from "../apps/server/src/skills.ts";
import { Project } from "../packages/storage/src/index.ts";
import { currentSkillPins } from "../packages/domain/src/skill-selection.ts";
import { rpcHost } from "./rpc-fixture.ts";
import { skillPortability, selectSkill, allowSkillCopy } from "../packages/domain/src/skill-selection.ts";

test("pinning is conditional, idempotent and recoverable without the library or index", async t => {
  const { root, create } = example(t);
  const project = new Project(root);
  const dir = create("units");
  const readPin = async () => {
    const { sourceId, skillId, version, digest } = (await listProjectSkills(root)).skills[0];
    assert.equal(sourceId, "project");
    return { sourceId: "project" as const, skillId, version, digest };
  };
  const index = path.join(project.dir, "index.sqlite");
  try {
    const first = { pin: await readPin(), expectedEventId: null };
    const receipt = await pinProjectSkill(project, root, "first", first);
    fs.writeFileSync(path.join(dir, "SKILL.md"), "revised private source");
    assert.deepEqual(await pinProjectSkill(project, root, "first", first), receipt);
    await assert.rejects(pinProjectSkill(project, root, "changed", first), /unavailable/);
    const next = { pin: await readPin(), expectedEventId: receipt.eventId };
    await assert.rejects(pinProjectSkill(project, root, "first", next), /identity conflict/);
    await assert.rejects(pinProjectSkill(project, root, "stale", { ...next, expectedEventId: null }), /pin changed/);
    const updated = await pinProjectSkill(project, root, "next", next);
    assert.equal(updated.seq, receipt.seq + 1);
    assert.ok(!JSON.stringify(project.events).includes("revised private source"));
    fs.renameSync(dir, path.join(root, "disconnected"));
    project.close();
    fs.unlinkSync(index);
    const reopened = new Project(root);
    try {
      assert.deepEqual(currentSkillPins(reopened.events).get("units"), updated);
      assert.deepEqual(await pinProjectSkill(reopened, root, "first", first), receipt);
      assert.deepEqual((await listProjectSkills(root)).skills, []);
      reopened.assertHealthy();
    } finally {
      reopened.close();
    }
  } finally {
    project.close();
  }
});

test("skill.pin validates the reviewed identity and never accepts a path from RPC", async t => {
  const { root, projectId, send } = await rpcHost(t, () => undefined);
  const fixture = example(t);
  fs.cpSync(fixture.create("units"), path.join(root, ".adept", "skills", "units"), { recursive: true });
  const { skillId, version, digest, sourceId } = (await listProjectSkills(root)).skills[0];
  const data = { projectId, requestId: "approve", pin: { skillId, version, digest, sourceId }, expectedEventId: null };
  await assert.rejects(send("skill.pin", { ...data, root }));
  await assert.rejects(send("skill.pin", { ...data, pin: { ...data.pin, digest: "0".repeat(64) } }));
  assert.deepEqual(await send("skill.pins", { projectId }), []);
  const receipt = await send("skill.pin", data);
  assert.deepEqual(await send("skill.pin", data), receipt);
  assert.deepEqual(await send("skill.pins", { projectId }), [receipt]);
});

test("the pinned built-in calls Pint, records conflicts and cannot run a same-name project method", async t => {
  const { projectId, send, root } = await rpcHost(t, () => undefined);
  const fixture = example(t);
  fs.cpSync(fixture.create("dimensional-analysis"), path.join(root, ".adept", "skills", "dimensional-analysis"), {
    recursive: true,
  });
  const catalog = await send("skill.list", { projectId });
  const pin = async (index: number, expectedEventId: string | null) => {
    const { skillId, sourceId, version, digest } = catalog.skills[index];
    return send("skill.pin", {
      projectId,
      requestId: "pin-" + index,
      pin: { skillId, sourceId, version, digest },
      expectedEventId,
    });
  };
  const selected = await pin(0, null);
  const input = { value: 125, fromUnit: "cm", toUnit: "m" };
  const params = { projectId, requestId: "convert", pinEventId: selected.eventId, input };
  const [first, second] = await Promise.all([send("skill.runUnits", params), send("skill.runUnits", params)]);
  assert.deepEqual(first, second);
  assert.equal(first.result.value, 1.25);
  assert.equal(first.result.dimensionality, "[length]");
  await assert.rejects(send("skill.runUnits", { ...params, input: { ...input, value: 2 } }));
  const mismatch = await send("skill.runUnits", { ...params, requestId: "mismatch", input: { ...input, toUnit: "s" } });
  assert.equal(mismatch.result.passed, false);
  const replacement = await pin(1, selected.eventId);
  await assert.rejects(send("skill.runUnits", { ...params, requestId: "old" }));
  await assert.rejects(send("skill.runUnits", { ...params, requestId: "project", pinEventId: replacement.eventId }));
  assert.deepEqual(await send("skill.runUnits", params), first);
});
test("local sources respect group membership, disconnection and pinned identity on collisions", async t => {
  const { server, projectId, send, root } = await rpcHost(t, () => undefined);
  const source = example(t).create("units");
  const libraries = path.join(server.hostDir, "skills");
  const connections = path.join(libraries, "connections.json");
  fs.cpSync(source, path.join(libraries, "groups", "lab", "units"), { recursive: true });
  fs.cpSync(source, path.join(libraries, "groups", "other", "units"), { recursive: true });
  fs.cpSync(source, path.join(root, ".adept", "skills", "units"), { recursive: true });
  fs.writeFileSync(
    connections,
    JSON.stringify({
      groups: [
        { id: "lab", projects: [projectId] },
        { id: "other", projects: ["different"] },
      ],
    }),
  );
  const catalog = () => send("skill.list", { projectId });
  const before = await catalog();
  assert.deepEqual(
    before.skills.map((s: { sourceId: string }) => s.sourceId),
    ["builtin", "project", "group:lab"],
  );
  const { sourceId, skillId, version, digest } = before.skills[2];
  const pin = { sourceId, skillId, version, digest };
  const saved = await send("skill.pin", { projectId, requestId: "lab", pin, expectedEventId: null });
  fs.cpSync(source, path.join(libraries, "personal", "units"), { recursive: true });
  const all = await catalog();
  assert.equal(all.skills.length, 4);
  assert.equal(selectSkill("units", all.skills, { priority: ["personal"], allowCopy: false }, pin).state, "pinned");
  fs.writeFileSync(connections, JSON.stringify({ groups: [] }));
  const disconnected = await catalog();
  assert.equal(
    selectSkill("units", disconnected.skills, { priority: ["personal"], allowCopy: false }, pin).state,
    "pinned-unavailable",
  );
  assert.deepEqual(await send("skill.pins", { projectId }), [saved]);
  assert.ok(!JSON.stringify(saved).includes(server.hostDir));
  await assert.rejects(send("skill.pin", { projectId, requestId: "substitute", pin, expectedEventId: saved.eventId }));
  fs.writeFileSync(connections, JSON.stringify({ groups: [{ id: "../personal", projects: [projectId] }] }));
  assert.equal((await catalog()).issues[0].name, "connections");
});

test("skill.list reads only the opened project's catalog and detects later edits", async t => {
  const { root, projectId, send } = await rpcHost(t, () => undefined);
  const initial = await send("skill.list", { projectId });
  assert.deepEqual(
    initial.skills.map((s: { sourceId: string }) => s.sourceId),
    ["builtin"],
  );
  assert.deepEqual(initial.issues, []);
  const dir = path.join(root, ".adept", "skills", "example");
  fs.mkdirSync(dir, { recursive: true });
  const response = await send("skill.list", { projectId });
  assert.deepEqual(response.issues, [{ name: "example", reason: "MISSING_MANIFEST" }]);
  await assert.rejects(send("skill.list", { projectId, root: "elsewhere" }));
});

test("pins take precedence over priority and copy consent only covers the selected revision", async t => {
  const { root, create } = example(t);
  create("units", { distribution: "copy-permitted" });
  const [skill] = (await listProjectSkills(root)).skills;
  const lab = { ...skill, sourceId: "lab" };
  const policy = { priority: [], allowCopy: true };
  const both = [skill, lab];
  const preview = skillPortability(
    [
      { ...lab, libraryAllowsCopy: false },
      { ...skill, libraryAllowsCopy: true },
    ],
    [],
    {
      policies: [{ ...policy, skillId: "units", mandatoryPinEventId: null, eventId: "policy" }],
      copies: [],
    },
  );
  assert.deepEqual(
    preview.candidates.map(c => c.status),
    ["restricted", "needsConsent"],
  );
  assert.equal(preview.recordedBytes, 0);
  assert.equal(preview.current.length, 0);
  assert.equal(selectSkill("units", both, policy).state, "choose");
  assert.deepEqual(selectSkill("units", both, { ...policy, priority: ["lab"] }), { state: "confirm", revision: lab });
  assert.deepEqual(selectSkill("units", both, { ...policy, priority: ["lab"] }, skill), {
    state: "pinned",
    revision: skill,
  });
  assert.equal(selectSkill("units", [skill], { ...policy, mandatory: lab }).state, "pinned-unavailable");
  assert.equal(selectSkill("units", both, { ...policy, mandatory: lab }, skill).state, "policy-conflict");
  assert.equal(allowSkillCopy(lab, policy), false);
  assert.equal(allowSkillCopy(lab, policy, skill), false);
  assert.equal(allowSkillCopy(lab, policy, lab), true);
  assert.equal(allowSkillCopy(lab, { ...policy, allowCopy: false }, lab), false);
  const changed = { ...lab, digest: "0".repeat(64) };
  assert.equal(allowSkillCopy(changed, policy, lab), false);
  assert.equal(selectSkill("units", [skill, changed], policy, lab).state, "pinned-unavailable");
});

function example(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT навыки "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const base = path.join(root, ".adept", "skills");
  const create = (skillId: string, fields: Record<string, unknown> = {}) => {
    const dir = path.join(base, skillId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify({
        schema: 1,
        skillId,
        title: "Dimensional analysis",
        version: "1.0.0",
        inputs: ["mass"],
        outputs: ["dimension"],
        dependencies: [],
        permissions: ["read-inputs"],
        ...fields,
      }),
    );
    fs.writeFileSync(path.join(dir, "SKILL.md"), "instructions");
    return dir;
  };
  return { root, base, create };
}
test("project catalog hashes relative paths and bytes without returning the source", async t => {
  const { root, create } = example(t);
  const dir = create("units");
  const script = path.join(dir, "method.py");
  fs.writeFileSync(script, "raise Exception('never execute')");
  const catalog = await listProjectSkills(root);
  assert.deepEqual(catalog.issues, []);
  assert.equal(catalog.skills.length, 1);
  assert.equal(catalog.skills[0].manifest.distribution, "reference");
  assert.equal(catalog.skills[0].files.length, 3);
  assert.ok(!JSON.stringify(catalog).includes("never execute"));
  assert.deepEqual(await listProjectSkills(root), catalog);
  fs.writeFileSync(script, "changed");
  const changed = (await listProjectSkills(root)).skills[0].digest;
  assert.notEqual(changed, catalog.skills[0].digest);
  fs.renameSync(script, path.join(dir, "another.py"));
  assert.notEqual((await listProjectSkills(root)).skills[0].digest, changed);
});
test("malformed skills, links and oversized files cannot hide a valid skill", async t => {
  const { root, base, create } = example(t);
  create("good");
  create("wrong", { skillId: "good" });
  create("permissions", { permissions: ["admin"] });
  const big = create("big");
  fs.writeFileSync(path.join(big, "large"), Buffer.alloc(2 * 1024 * 1024 + 1));
  const other = path.join(root, "outside");
  fs.mkdirSync(other);
  fs.symlinkSync(other, path.join(base, "linked"), "junction");
  const hard = create("hard");
  fs.writeFileSync(path.join(other, "file"), "secret");
  fs.linkSync(path.join(other, "file"), path.join(hard, "file"));
  const { skills, issues } = await listProjectSkills(root);
  assert.deepEqual(
    skills.map(s => s.skillId),
    ["good"],
  );
  assert.deepEqual(
    issues.map(i => i.reason),
    ["SIZE_LIMIT", "UNSAFE_FILE", "UNSAFE_DIRECTORY", "INVALID_MANIFEST", "ID_MISMATCH"],
  );
});

test("distribution requires library permission, an exact pin and project policy, and survives transfer", async t => {
  const { root, create } = example(t);
  const { copyProjectSkill, skillCatalog } = await import("../apps/server/src/skills.ts");
  const { currentSkillPolicies } = await import("../packages/domain/src/skill-selection.ts");
  const project = new Project(root);
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-methods-"));
  t.after(() => fs.rmSync(hostDir, { recursive: true, force: true, maxRetries: 5 }));
  try {
    const source = create("units", { distribution: "copy-permitted" });
    const copy = path.join(hostDir, "skills", "personal", "units");
    fs.cpSync(source, copy, { recursive: true });
    const catalog = await skillCatalog(root, { hostDir, projectId: project.projectId });
    const { sourceId, skillId, version, digest, files } = catalog.skills.find(s => s.sourceId === "personal")!;
    const pin = { sourceId, skillId, version, digest };
    const { eventId: pinEventId } = await pinProjectSkill(
      project,
      root,
      "pin",
      { pin, expectedEventId: null },
      hostDir,
    );
    const data = {
      skillId,
      priority: ["personal", "project"],
      allowCopy: true,
      mandatoryPinEventId: pinEventId,
      expectedEventId: null,
    };
    const { eventId: policyEventId } = project.commit({ type: "SkillPolicyChanged", requestId: "lock", data });
    assert.throws(() => project.commit({ type: "SkillPolicyChanged", requestId: "stale", data }), /policy/);
    await assert.rejects(
      pinProjectSkill(
        project,
        root,
        "replace",
        { pin: { ...pin, sourceId: "project" }, expectedEventId: pinEventId },
        hostDir,
      ),
      /mandatory/,
    );
    const request = { pinEventId, policyEventId, consent: pin };
    const run = () => copyProjectSkill(project, root, hostDir, "copy", request);
    await assert.rejects(run(), /permit/);
    fs.writeFileSync(
      path.join(hostDir, "skills", "connections.json"),
      JSON.stringify({ groups: [], allowPersonalCopy: true }),
    );
    fs.writeFileSync(path.join(copy, "SKILL.md"), "changed");
    await assert.rejects(run(), /permit/);
    fs.writeFileSync(path.join(copy, "SKILL.md"), "instructions");
    const receipt = await run();
    assert.equal(receipt.fileCount, 2);
    fs.unlinkSync(path.join(copy, "SKILL.md"));
    assert.deepEqual(await run(), receipt);
    const { moveSnapshot } = await import("../apps/server/src/data.ts");
    create("restricted");
    const restricted = (await listProjectSkills(root)).skills.find(s => s.skillId === "restricted")!;
    await pinProjectSkill(
      project,
      root,
      "pin-restricted",
      {
        pin: {
          skillId: restricted.skillId,
          version: restricted.version,
          digest: restricted.digest,
          sourceId: "project",
        },
        expectedEventId: null,
      },
      hostDir,
    );
    const exported = path.join(hostDir, "portable");
    await moveSnapshot(project.dir, exported, project);
    const manifest = path.join(exported, "snapshot.json");
    const snapshot = JSON.parse(fs.readFileSync(manifest, "utf8"));
    assert.deepEqual(
      snapshot.skills.map((s: { distribution: string }) => s.distribution),
      ["archived", "reference"],
    );
    assert.equal(snapshot.skills[0].bytes, receipt.bytes);
    assert.equal(snapshot.skills[1].files, 0);
    const fresh = path.join(hostDir, "fresh");
    await moveSnapshot(exported, fresh);
    const recovered = new Project(fresh);
    try {
      assert.equal(currentSkillPins(recovered.events).size, 2);
      assert.deepEqual((await listProjectSkills(fresh)).skills, []);
      assert.equal(recovered.bytes(files.find(f => f.path === "SKILL.md")!.digest).toString(), "instructions");
    } finally {
      recovered.close();
    }
    snapshot.skills[1].distribution = "archived";
    fs.writeFileSync(manifest, JSON.stringify(snapshot));
    await assert.rejects(moveSnapshot(exported, path.join(hostDir, "tampered")), /report mismatch/);
    const archive = path.join(hostDir, "archive.json");
    project.archive(archive);
    const dest = path.join(hostDir, "restored");
    Project.restore(archive, dest);
    const restored = new Project(dest);
    try {
      assert.ok(restored.verify().ok);
      const rules = currentSkillPolicies(restored.events);
      assert.deepEqual(rules.copies, [receipt]);
      const pins = [...currentSkillPins(restored.events).values()];
      const report = skillPortability([], pins, rules);
      assert.equal(report.current[0].status, "archived");
      assert.equal(report.current[0].sourceAvailable, false);
      assert.equal(report.recordedBytes, receipt.bytes);
      assert.deepEqual(report.historicalCopies, []);
      const changed = skillPortability([], [{ ...pins[0], eventId: "replacement" }], rules);
      assert.equal(changed.current[0].status, "missing");
      assert.deepEqual(changed.historicalCopies, [receipt]);
      assert.equal(changed.recordedBytes, receipt.bytes);
      assert.equal(restored.bytes(files.find(f => f.path === "SKILL.md")!.digest).toString(), "instructions");
      assert.deepEqual((await listProjectSkills(dest)).skills, []);
    } finally {
      restored.close();
    }
  } finally {
    project.close();
  }
});

test("Git skill preview is inert, commit-specific and cannot displace a reviewed method", async t => {
  const { root, create } = example(t);
  const { execFileSync } = await import("node:child_process");
  const { skillCatalog, previewGitSkills, activateGitSkills } = await import("../apps/server/src/skills.ts");
  const { libraryRemote } = await import("../packages/execution/src/skill-fetch.ts");
  for (const bad of [
    "http://host/project",
    "https://user:secret@host/p",
    "ext::command",
    "ssh://-oProxyCommand/x",
    "https://host/repo?secret",
  ])
    assert.throws(() => libraryRemote(bad));
  assert.equal(libraryRemote("https://example.org/a/b.git"), "https");
  assert.equal(libraryRemote("ssh://git@example.org:2222/a/b.git"), "ssh");
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT git skills "));
  t.after(() => fs.rmSync(hostDir, { recursive: true, force: true, maxRetries: 5 }));
  const repo = path.join(hostDir, "library");
  const folder = path.join(repo, "skills", "units");
  fs.cpSync(create("units"), folder, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      windowsHide: true,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(hostDir, "empty") },
    }).trim();
  git("init", "-q");
  const commit = () => {
    git("add", "skills");
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.org", "commit", "-qm", "method");
    return git("rev-parse", "HEAD");
  };
  const p = new Project(root);
  try {
    const { projectId } = p;
    const catalog = async () =>
      (await skillCatalog(root, { hostDir, projectId })).skills.filter(s => s.sourceId.startsWith("git:"));
    const head = commit();
    const { dataHost } = await import("./data-fixture.ts");
    const { ws, ipc, written, server, projectId: localId } = await dataHost(t);
    const ipcBefore = written();
    const command = { kind: "preview", id: "lab", remote: repo, allowCopy: false };
    assert.equal((await ws.refused("skill.library", { command }))[0], "UNAUTHORIZED");
    server.setProjectTrust(localId, false);
    assert.equal((await ipc.refused("skill.library", { command }))[0], "UNAUTHORIZED");
    server.setProjectTrust(localId, true);
    assert.equal((await ws.refused("skill.library", { command }))[0], "UNAUTHORIZED");
    const review = await ipc.call("skill.library", { command });
    assert.equal(review.commit, head);
    assert.equal(review.changes[0].change, "added");
    assert.ok(!JSON.stringify(review).includes(JSON.stringify(repo).slice(1, -1)));
    const activate = { kind: "activate", reviewDigest: review.reviewDigest };
    assert.equal((await ws.refused("skill.library", { command: activate }))[0], "UNAUTHORIZED");
    assert.equal((await ipc.call("skill.library", { command: activate })).commit, head);
    assert.ok(
      (await ipc.call("skill.list", {})).skills.some((s: { sourceId: string }) => s.sourceId.startsWith("git:")),
    );
    assert.deepEqual(written(), ipcBefore);
    const first = await previewGitSkills(hostDir, projectId, "lab", repo);
    assert.equal(first.next.commit, head);
    assert.deepEqual(await catalog(), []);
    await activateGitSkills(hostDir, projectId, first.reviewDigest);
    const { sourceId, skillId, version, digest } = (await catalog())[0];
    assert.equal(sourceId, "git:lab@" + head);
    const pin = { sourceId, skillId, version, digest };
    await pinProjectSkill(p, root, "pin", { pin, expectedEventId: null }, hostDir);
    fs.writeFileSync(path.join(folder, "SKILL.md"), "next");
    const manifest = path.join(folder, "manifest.json");
    const data = JSON.parse(fs.readFileSync(manifest, "utf8"));
    fs.writeFileSync(manifest, JSON.stringify({ ...data, permissions: ["run-r"] }));
    const next = commit();
    const second = await previewGitSkills(hostDir, projectId, "lab", repo);
    assert.equal(second.previous?.commit, head);
    assert.deepEqual(second.changes, [
      {
        skillId: "units",
        change: "modified",
        addedPermissions: ["run-r"],
        removedPermissions: ["read-inputs"],
        addedFiles: [],
        modifiedFiles: ["SKILL.md", "manifest.json"],
        removedFiles: [],
      },
    ]);
    assert.notEqual(second.before[0].digest, second.skills[0].digest);
    assert.equal((await catalog()).length, 1);
    await activateGitSkills(hostDir, projectId, second.reviewDigest);
    assert.deepEqual(
      (await catalog()).map(s => s.sourceId),
      ["git:lab@" + next, sourceId],
    );
    assert.deepEqual(currentSkillPins(p.events).get("units")?.pin, pin);
    await assert.rejects(activateGitSkills(hostDir, projectId, first.reviewDigest), /changed since preview/);
    git("checkout", "--detach", head);
    const rollback = await previewGitSkills(hostDir, projectId, "lab", repo);
    await activateGitSkills(hostDir, projectId, rollback.reviewDigest);
    assert.equal((await catalog())[0].sourceId, sourceId);
    fs.writeFileSync(path.join(folder, "manifest.json"), "{}");
    commit();
    await assert.rejects(previewGitSkills(hostDir, projectId, "lab", repo), /Invalid Git/);
    assert.equal((await catalog()).length, 2);
  } finally {
    p.close();
  }
});
