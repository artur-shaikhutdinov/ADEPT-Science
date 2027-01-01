import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { rPlan, parseRLock, verifyRPins } from "../packages/execution/src/r-install.ts";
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

test("renv pins select exact package versions and bind the reviewed lock bytes", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "renv-fixture-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const p = { Package: "IRkernel", Version: "1.3.2", Source: "Repository", Repository: "CRAN" };
  const bytes = (record: object, Version = "4.6.2") =>
    Buffer.from(JSON.stringify({ R: { Version }, Packages: { IRkernel: record } }));
  const lock = parseRLock(bytes(p));
  const plan = rPlan("win32-x64", packages, lock);
  assert.notEqual(plan.planDigest, rPlan("win32-x64", packages).planDigest);
  assert.notEqual(
    plan.planDigest,
    rPlan("win32-x64", packages, parseRLock(Buffer.concat([bytes(p), Buffer.from("\n")]))).planDigest,
  );
  assert.throws(() => rPlan("win32-x64", packages, parseRLock(bytes({ ...p, Version: "1.3.1" }))));
  assert.throws(() => parseRLock(bytes(p, "4.6.1")));
  for (const change of [{ Source: "GitHub" }, { Repository: "custom" }, { Version: "1.3.*" }, { Package: "../bad" }])
    assert.throws(() => parseRLock(bytes({ ...p, ...change })));
  const lib = path.join(root, "lib/R/library/IRkernel");
  await fs.mkdir(lib, { recursive: true });
  const description = path.join(lib, "DESCRIPTION");
  await fs.writeFile(description, "Package: IRkernel\r\nVersion: 1.3.2\r\n");
  await verifyRPins(root, lock);
  await fs.writeFile(description, "Package: IRkernel\nVersion: 1.3.1\n");
  await assert.rejects(verifyRPins(root, lock), /differs/);
});
