import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listProjectSkills, pinProjectSkill } from "../apps/server/src/skills.ts";
import { Project } from "../packages/storage/src/index.ts";
import { currentSkillPins } from "../packages/domain/src/skill-selection.ts";
import { rpcHost } from "./rpc-fixture.ts";
import { selectSkill, allowSkillCopy } from "../packages/domain/src/skill-selection.ts";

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

test("skill.list reads only the opened project's catalog and detects later edits", async t => {
  const { root, projectId, send } = await rpcHost(t, () => undefined);
  assert.deepEqual(await send("skill.list", { projectId }), { skills: [], issues: [] });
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
