// Use a dedicated host directory. A marker in the attempt output proves the cell was actually running.
import { kernelProfile } from "../packages/execution/src/kernel-install.ts";
import { runPythonCells } from "../packages/execution/src/python-cells.ts";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { nativeProfile, runNativeCells } from "../packages/execution/src/native-cells.ts";

const host = process.env.ADEPT_TEST_NATIVE_KERNELS;
assert.ok(host);
// Bubblewrap uses a private PID namespace. Match the bind-mounted working directory
// and the namespace-local PID before checking liveness from the host.
async function hostPid(out: string, pid: number) {
  if (process.platform !== "linux") return pid;
  const expected = await fs.stat(out);
  for (const name of await fs.readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const dir = await fs.stat("/proc/" + name + "/cwd").catch(() => null);
    if (!dir || dir.dev !== expected.dev || dir.ino !== expected.ino) continue;
    const status = await fs.readFile("/proc/" + name + "/status", "utf8").catch(() => "");
    if (
      Number(
        status
          .match(/^NSpid:(.*)$/m)?.[1]
          .trim()
          .split(/\s+/)
          .at(-1),
      ) === pid
    )
      return Number(name);
  }
  throw Error("Missing live sandbox process");
}
async function stopped(pid: number) {
  for (let i = 0; i < 40; i++) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      assert.equal((e as NodeJS.ErrnoException).code, "ESRCH");
      return;
    }
    await delay(50);
  }
  throw Error("Process survived cancellation");
}
for (const engine of ["python", "r", "julia"] as const) {
  const installation = engine === "python" ? null : await nativeProfile(host, engine);
  const staging: string = await fs.mkdtemp(path.join(host, "cancel-"));
  const controller = new AbortController();
  const cells =
    engine === "python"
      ? [
          `import os,sys,subprocess,time
from pathlib import Path
Path("running").write_text(str(os.getpid()))
child = subprocess.Popen([sys.executable,"-c","import os,time,pathlib; pathlib.Path('child').write_text(str(os.getpid())); time.sleep(120)"])
time.sleep(120)`,
        ]
      : engine === "r"
        ? [
            `
writeLines(as.character(Sys.getpid()),"running")
writeLines('writeLines(as.character(Sys.getpid()),"child"); Sys.sleep(120)',"child.R")
if (.Platform$OS.type == "windows") {
  Sys.setenv(R_DEFAULT_PACKAGES="NULL",R_ENABLE_JIT="0")
  system2(file.path(R.home("bin"),"Rscript.exe"),c("--vanilla","child.R"),wait=FALSE)
} else {
  child <- parallel::mcparallel({writeLines(as.character(Sys.getpid()),"child");Sys.sleep(120)})
}
Sys.sleep(120)`,
          ]
        : [
            `
write("running",string(getpid()))
cmd = Cmd([joinpath(ENV["ADEPT_INPUT_DIR"],"bin",Sys.iswindows() ? "julia.exe" : "julia"),"--startup-file=no","-e","write(\\"child\\",string(getpid()));sleep(120)"])
# Use real sandbox-local descriptors rather than opening the Windows NUL device.
open("child.log","w+") do io
    run(pipeline(cmd, stdin=io, stdout=io, stderr=io);wait=false)
end
sleep(120)`,
          ];
  const start = performance.now();
  const python = engine === "python" ? kernelProfile(process.env.ADEPT_TEST_IPYKERNEL ?? host) : null;
  const run: Promise<{ error: string; cancelled?: boolean }> = (
    engine === "python"
      ? runPythonCells(staging, python!, cells, controller.signal)
      : runNativeCells(
          staging,
          engine,
          installation!.source,
          installation!.profile,
          installation!.program,
          cells,
          controller.signal,
        )
  ).then(
    result => ({ error: engine + " exited before cancellation: " + JSON.stringify(result.rows).slice(0, 2000) }),
    e => ({ error: String(e), cancelled: controller.signal.aborted && e === controller.signal.reason }),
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
    const [folder] = await fs.readdir(staging);
    const out = path.join(staging, folder, "out");
    pid = await hostPid(out, pid);
    child = await hostPid(out, child);
    process.kill(child, 0);
    process.kill(pid, 0);
    const cancel = performance.now();
    controller.abort();
    const finish = await run;
    assert.ok(finish.cancelled, finish.error);
    await Promise.all([stopped(pid), stopped(child)]);
    assert.deepEqual(await fs.readdir(staging), []);
    console.log({
      engine,
      version: installation?.profile.version ?? python?.python,
      startMs: Math.round(cancel - start),
      cancelAndCleanupMs: Math.round(performance.now() - cancel),
    });
  } finally {
    controller.abort();
    await run;
    await fs.rm(staging, { recursive: true, force: true, maxRetries: 5 });
  }
}
