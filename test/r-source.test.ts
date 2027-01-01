import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { environmentManager } from "../apps/server/src/environment-manager.ts";
import { test } from "node:test";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { prepareRSource } from "../packages/execution/src/r-source.ts";
import { nativeProfile, nativeDiff, restoreNative, runNativeCells } from "../packages/execution/src/native-cells.ts";

const testHost = process.env.ADEPT_TEST_NATIVE_KERNELS;
test(
  "Reviewed pure R source build stages a new profile without changing the active kernel",
  { skip: !testHost, timeout: 240000 },
  async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "R исходники "));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, "R"));
    await fs.writeFile(
      path.join(root, "DESCRIPTION"),
      `Package: adeptprobe
Type: Package
Title: ADEPT Probe
Version: 0.0.1
Author: ADEPT Science
Maintainer: ADEPT Science <probe@example.invalid>
Description: Isolated reference calculation.
License: MIT
`,
    );
    await fs.writeFile(path.join(root, "NAMESPACE"), "export(period)\n");
    const code = path.join(root, "R", "period.R");
    await fs.writeFile(code, "period <- function(k) 2*pi/sqrt(k)\n");
    const original = await nativeProfile(testHost!, "r");
    const host = await fs.mkdtemp(path.join(testHost!, "source-test-"));
    t.after(() => fs.rm(host, { recursive: true, force: true, maxRetries: 5 }));
    const folder = path.join(host, "toolchains", "r-kernel");
    await fs.mkdir(folder, { recursive: true });
    await fs.copyFile(path.resolve(original.source, "../profile.json"), path.join(folder, "profile.json"));
    await fs.cp(original.source, path.join(folder, "files"), { recursive: true, verbatimSymlinks: true });
    const base = await nativeProfile(host, "r");
    const plan = await prepareRSource(host!, root);
    assert.ok("inventory" in plan);
    assert.equal(plan.profileDigest, base.profileDigest);
    await fs.appendFile(code, "# revised\n");
    await assert.rejects(prepareRSource(host!, root, plan.planDigest), /changed/);
    await assert.rejects(prepareRSource(host!, root, plan.planDigest, AbortSignal.abort()), /abort/i);
    const manage = environmentManager();
    const trust = () => {};
    const next = await manage(
      host,
      "a",
      { operationId: randomUUID(), engine: "r", action: { kind: "source", directory: root } },
      trust,
    );
    assert.ok(next.kind === "source");
    assert.ok(!JSON.stringify(next).includes(root));
    const command = {
      operationId: randomUUID(),
      engine: "r",
      action: { kind: "build", planDigest: next.planDigest },
    } as const;
    await assert.rejects(manage(host, "b", command, trust), /Review/);
    const result = await manage(host, "a", command, trust);
    assert.ok(result.kind === "diff");
    assert.deepEqual(result.added, ["adeptprobe 0.0.1"]);
    const receipt = JSON.parse(await fs.readFile(path.join(folder, "versions", result.id, "build.json"), "utf8"));
    assert.match(receipt.outputDigest, /^[a-f0-9]{64}$/);
    assert.match(JSON.stringify(await nativeDiff(host!, "r", result.id)), /adeptprobe 0.0.1/);
    assert.equal((await nativeProfile(host, "r")).profileDigest, base.profileDigest);
    await restoreNative(host, "r", result.id);
    const { source, profile, program } = await nativeProfile(host, "r");
    const check = await runNativeCells(host, "r", source, profile, program, [
      "stopifnot(abs(adeptprobe::period(9)-2*pi/3)<1e-12); 42",
    ]);
    assert.equal(check.rows[0].status, "ok");
    assert.match(JSON.stringify(check.rows[0].outputs), /42/);
  },
);
