import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { juliaPlan, prepareJulia } from "../packages/execution/src/julia-install.ts";

test("Julia review identifies each distribution and the exact IJulia tree", async () => {
  const platforms = ["win32-x64", "darwin-x64", "darwin-arm64", "linux-x64", "linux-arm64"];
  const plans = await Promise.all(platforms.map(juliaPlan));
  assert.equal(new Set(plans.map(p => p.planDigest)).size, platforms.length);
  for (const plan of plans) {
    assert.match(plan.sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(
      plan.packages.find(p => p.name === "IJulia"),
      { name: "IJulia", version: "1.34.5", tree: "fe87b325b97d9a9d0fcfebab74de586968430c99" },
    );
    assert.deepEqual(plan, await juliaPlan(plan.platform));
  }
  await assert.rejects(juliaPlan("unsupported"), /Unsupported/);
});

test("Julia staging refuses stale approval, cancelled plans and damaged cached downloads", async t => {
  const host = await fs.mkdtemp(path.join(os.tmpdir(), "adept-julia-"));
  t.after(() => fs.rm(host, { recursive: true, force: true }));
  const plan = await juliaPlan(process.platform + "-" + process.arch);
  await assert.rejects(prepareJulia(host, "0".repeat(64)), /Changed Julia/);
  await assert.rejects(prepareJulia(host, plan.planDigest, AbortSignal.abort()), { name: "AbortError" });
  assert.deepEqual(await fs.readdir(host), []);
  const base = path.join(host, "toolchains");
  await fs.mkdir(base);
  await fs.writeFile(path.join(base, plan.archive), "damaged");
  await assert.rejects(prepareJulia(host, plan.planDigest), /integrity failure/);
  assert.deepEqual(await fs.readdir(base), [plan.archive]);
});
