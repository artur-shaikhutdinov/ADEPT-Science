import { test } from "node:test";
import assert from "node:assert/strict";
import { rPlan } from "../packages/execution/src/r-install.ts";
const packages = ["r-base=4.6.2", "r-irkernel=1.3.2", "r-renv=1.3.1"].map(spec => {
  const [name, version] = spec.split("=");
  return {
    name,
    version,
    url: "https://conda.anaconda.org/conda-forge/win-64/" + name + "-" + version + "-x.conda",
    sha256: "0".repeat(64),
    size: 10,
  };
});
test("R approval includes platform, manager, archives and hashes and excludes local paths", () => {
  const plan = rPlan(
    "win32-x64",
    packages.map(p => ({ ...p, cache: "private" })),
  );
  assert.equal(plan.bytes, 30);
  assert.equal(JSON.stringify(plan).includes("private"), false);
  assert.deepEqual(plan, rPlan("win32-x64", packages));
  assert.notEqual(
    plan.planDigest,
    rPlan(
      "win32-x64",
      packages.map(p => ({ ...p, sha256: "1".repeat(64) })),
    ).planDigest,
  );
});
test("R plan refuses duplicate or missing packages, wrong platforms and external URLs", () => {
  for (const values of [
    [...packages, packages[0]],
    packages.slice(1),
    packages.map(p => ({ ...p, version: "other" })),
    packages.map(p => ({ ...p, url: p.url + "?redirect=elsewhere" })),
    packages.map(p => ({ ...p, url: p.url.replace("win-64", "osx-64") })),
    packages.map(p => ({ ...p, sha256: "" })),
  ]) {
    assert.throws(() => rPlan("win32-x64", values));
  }
});
