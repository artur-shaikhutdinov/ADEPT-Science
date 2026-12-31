import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkLakeProject } from "../packages/execution/src/lake.ts";

import { simpleLakeLibraries } from "../packages/execution/src/lake-windows.ts";

test("the Windows piped compiler is limited to default local libraries", () => {
  const basic = 'name = "sample"\n[[lean_lib]]\nname = "Model"';
  assert.ok(simpleLakeLibraries(basic, ["Model.lean", "Model/Base.lean"]));
  assert.ok(!simpleLakeLibraries(basic, ["Other.lean"]));
  assert.ok(!simpleLakeLibraries(basic + '\nmoreLeanArgs = ["-DautoImplicit=false"]', ["Model.lean"]));
  assert.ok(!simpleLakeLibraries(basic + '\n[[require]]\nname = "Pkg"', ["Model.lean"]));
});

const prefix = process.env.ADEPT_TEST_LEAN_PREFIX;
test(
  "Lake elaborates reviewed modules in a clean sandbox and never certifies an imported theorem",
  { skip: !prefix, timeout: 200000 },
  async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ADEPT проект Lake "));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const staging = path.join(root, "staging");
    await fs.mkdir(staging);
    await fs.writeFile(path.join(root, "lakefile.toml"), 'name = "exercise"\n[[lean_lib]]\nname = "Model"\n');
    await fs.writeFile(path.join(root, "Model.lean"), "def sample : Nat := 6 * 7\n");
    await fs.writeFile(
      path.join(root, "Check.lean"),
      "import Model\ntheorem expected : sample = 42 := rfl\n#print axioms expected\n",
    );
    const cache = path.join(root, ".lake", "build", "lib", "lean");
    await fs.mkdir(cache, { recursive: true });
    await fs.writeFile(path.join(cache, "Model.olean"), "untrusted cache");
    const run = (name = "Model.lean") =>
      checkLakeProject(prefix!, staging, root, "Check.lean", ["lakefile.toml", name]);
    await assert.rejects(run("../Model.lean"), /Invalid Lake/);
    await assert.rejects(run(".lake/build/lib/lean/Model.olean"), /Invalid Lake/);
    const pin = path.join(root, "lean-toolchain");
    await fs.writeFile(pin, "leanprover/lean4:nightly");
    await assert.rejects(run(), /Unsupported lean-toolchain/);
    await fs.writeFile(pin, "leanprover/lean4:v4.37.1\r\n");
    const good = await run();
    assert.ok(good.sources.some(s => s.name === "lean-toolchain"));
    assert.equal(good.status, "compiled", good.diagnostics);
    assert.match(good.diagnostics, /expected.*does not depend on any axioms/);
    if (process.platform === "win32") assert.match(good.driverDigest!, /^[a-f0-9]{64}$/);
    assert.equal(good.leanDigest, process.env.ADEPT_TEST_LEAN_DIGEST);
    await fs.writeFile(path.join(root, "Model.lean"), "def sample : Nat := 6 * 8\n");
    const bad = await run();
    assert.equal(bad.status, "failed");
    assert.notEqual(bad.sources[2].digest, good.sources[2].digest);
    assert.equal(await fs.readFile(path.join(cache, "Model.olean"), "utf8"), "untrusted cache");
    assert.deepEqual(await fs.readdir(staging), []);
  },
);
