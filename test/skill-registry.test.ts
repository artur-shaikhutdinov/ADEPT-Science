import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listProjectSkills } from "../apps/server/src/skills.ts";
import { rpcHost } from "./rpc-fixture.ts";
import { selectSkill, allowSkillCopy } from "../packages/domain/src/skill-selection.ts";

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
