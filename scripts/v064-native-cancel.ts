// Use a dedicated host directory. A marker in the attempt output proves the cell was actually running.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { nativeProfile, runNativeCells } from "../packages/execution/src/native-cells.ts";

const host = process.env.ADEPT_TEST_NATIVE_KERNELS;
assert.ok(host);
assert.equal(process.platform, "win32");
for (const engine of ["r", "julia"] as const) {
  const { profile, source, program } = await nativeProfile(host, engine);
  const staging: string = await fs.mkdtemp(path.join(host, "cancel-"));
  const controller = new AbortController();
  const cells =
    engine === "r"
      ? [
          `
writeLines(as.character(Sys.getpid()),"running")
writeLines('writeLines(as.character(Sys.getpid()),"child"); Sys.sleep(120)',"child.R")
system2(file.path(R.home("bin"),"Rscript.exe"),c("--vanilla","child.R"),wait=FALSE)
Sys.sleep(120)`,
        ]
      : [
          `
write("running",string(getpid()))
run(Cmd([joinpath(Sys.BINDIR,"julia.exe"),"--startup-file=no","-e","write(\\"child\\",string(getpid()));sleep(120)"]);wait=false)
sleep(120)`,
        ];
  const start = performance.now();
  const run = runNativeCells(staging, engine, source, profile, program, cells, controller.signal).then(
    () => ({ error: "unexpected success" }),
    e => ({ error: String(e) }),
  );
  try {
    let pid = 0,
      child = 0;
    while (!(pid && child) && performance.now() - start < 180000) {
      const done = await Promise.race([run, delay(50)]);
      if (done) throw Error(done.error);
      for (const folder of await fs.readdir(staging)) {
        const data = await fs.readFile(path.join(staging, folder, "out", "running"), "utf8").catch(() => "");
        if (/^\d+$/.test(data.trim())) pid = Number(data);
        const childData = await fs.readFile(path.join(staging, folder, "out", "child"), "utf8").catch(() => "");
        if (/^\d+$/.test(childData.trim())) child = Number(childData);
      }
    }
    assert.ok(pid && child && child !== pid);
    process.kill(child, 0);
    process.kill(pid, 0);
    const cancel = performance.now();
    controller.abort();
    const finish = await run;
    assert.notEqual(finish.error, "unexpected success");
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.throws(() => process.kill(child, 0), { code: "ESRCH" });
    assert.deepEqual(await fs.readdir(staging), []);
    console.log({
      engine,
      version: profile.version,
      startMs: Math.round(cancel - start),
      cancelAndCleanupMs: Math.round(performance.now() - cancel),
    });
  } finally {
    controller.abort();
    await run;
    await fs.rm(staging, { recursive: true, force: true, maxRetries: 5 });
  }
}
