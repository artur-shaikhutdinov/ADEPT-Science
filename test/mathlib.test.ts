import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { installMathlib, isMathlibCached, mathlibPlan, stageMathlib } from "../packages/execution/src/mathlib.ts";
import { checkLakeProject } from "../packages/execution/src/lake.ts";
import { runLeanCells } from "../packages/execution/src/lean.ts";

test("Mathlib rejects stale consent, archive damage and attempts to shadow dependencies", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mathlib-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const plan = mathlibPlan();
  assert.equal(plan.packages.length, 9);
  for (const p of plan.packages) {
    assert.match(
      p.url,
      /^https:\/\/codeload\.github\.com\/(?:leanprover-community|leanprover)\/[\w-]+\/tar\.gz\/[0-9a-f]{40}$/,
    );
    assert.match(p.sha256, /^[a-f0-9]{64}$/);
  }
  await assert.rejects(installMathlib(tmp, "0".repeat(64)), /Review/);
  await assert.rejects(stageMathlib(tmp, tmp, ["mathlib/A.lean"]), /shadows/);
  assert.deepEqual(await fs.readdir(tmp), []);
  const dir = path.join(tmp, "toolchains/archives/mathlib");
  await fs.mkdir(dir, { recursive: true });
  const p = plan.packages[0];
  const dest = path.join(dir, p.sha256 + ".tgz");
  await fs.writeFile(dest, "broken");
  await fs.truncate(dest, p.size);
  await assert.rejects(installMathlib(tmp, plan.planDigest), /mismatch/);
  await assert.rejects(stageMathlib(tmp, tmp, ["Check.lean"]), /digest mismatch/);
  assert.deepEqual(await fs.readdir(tmp), ["toolchains"]);
});
const host = process.env.ADEPT_TEST_MATHLIB;
test(
  "Mathlib and Batteries build from reviewed sources in the isolated compiler",
  { skip: !host, timeout: 640000 },
  async t => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lean-modules-"));
    t.after(() => fs.rm(tmp, { recursive: true, force: true }));
    await fs.writeFile(path.join(tmp, "lakefile.toml"), 'name = "sample"\n[[lean_lib]]\nname = "Demo"\n');
    await fs.writeFile(path.join(tmp, "Demo.lean"), "import Mathlib.Data.Nat.Init\nexample (x : ℕ) : x = x := rfl\n");
    const plan = mathlibPlan();
    const result = await checkLakeProject(
      path.join(host!, "toolchains", "lean-" + plan.version),
      host!,
      tmp,
      "Demo.lean",
      ["lakefile.toml"],
      undefined,
      true,
    );
    assert.equal(result.status, "compiled", result.diagnostics);
    assert.equal(result.mathlibPlanDigest, plan.planDigest);
    assert.equal(await isMathlibCached(host!), true);

    // V-06.4.4: Run Lean 4 notebook cells with cached Mathlib 4.37.1 directly.
    const leanPrefix = path.join(host!, "toolchains", "lean-" + plan.version);
    const leanSha = (await fs.readFile(path.join(leanPrefix, "lean.sha256"), "utf8")).trim();
    const cellRun = await runLeanCells(
      { prefix: leanPrefix, version: plan.version, executableSha256: leanSha },
      host!,
      ["import Mathlib.Data.Nat.Init", "theorem notebook_mathlib_ok (n : Nat) : n + 0 = n := Nat.add_zero n"],
      undefined,
      true,
    );
    assert.equal(cellRun.rows.length, 2);
    assert.equal(cellRun.mathlib, true);
    assert.ok(
      cellRun.rows.every(r => r.status === "ok"),
      JSON.stringify(cellRun.rows),
    );
  },
);
