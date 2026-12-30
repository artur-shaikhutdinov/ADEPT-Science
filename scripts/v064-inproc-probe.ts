// Internal feasibility probe. Only fixed inputs from source control are executed.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { once } from "node:events";
import os from "node:os";
import { normalizeSandboxGrant } from "../packages/contracts/src/index.ts";
import { buildWindowsSpawn, probeWindowsSandbox } from "../packages/execution/src/sandbox-win.ts";
import { executeSandboxedOnce } from "../packages/execution/src/sandbox-runner.ts";
const [, , runtime, root, project, depot] = process.argv;
assert.equal(process.platform, "win32");
assert.ok(runtime === "julia" || runtime === "r");
const { helper, report } = probeWindowsSandbox();
assert.ok(helper && report.driver === "win-job-appcontainer" && report.enforcedControls.includes("net-deny"));
const grant = normalizeSandboxGrant({
  network: "deny",
  requireOsSandbox: true,
  requiredControls: ["net-deny", "proc-tree-kill", "fs-ro-inputs", "fs-staging-only"],
  timeoutMs: 180000,
  maxProcesses: 16,
  maxMemoryMiB: 3072,
  maxOutputBytes: 4194304,
});
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-probe-"));
const server = net.createServer(socket => {
  connected = true;
  socket.destroy();
});
let connected = false;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const canary = path.join(dir, "private.txt");
  fs.writeFileSync(canary, "host-only");
  const [attemptIn, attemptOut, attemptTmp] = ["in", "out", "tmp"].map(name => {
    const p = path.join(dir, name);
    fs.mkdirSync(p);
    return p;
  });
  const copy = (from: string, to: string) =>
    fs.cpSync(from, path.join(attemptIn, to), { recursive: true, filter: p => !fs.lstatSync(p).isSymbolicLink() });
  const env: Record<string, string> = {
    ADEPT_PROBE_PORT: String(address.port),
    ADEPT_PROBE_FILE: canary,
    HOME: attemptTmp,
    USERPROFILE: attemptTmp,
    OPENBLAS_NUM_THREADS: "1",
  };
  const jl = runtime === "julia";
  const entrypointLogical = jl ? "v064-ijulia-inproc.jl" : "v064-irkernel-inproc.R";
  copy(path.join("scripts", entrypointLogical), entrypointLogical);
  if (jl) {
    for (const n of ["bin", "lib", "share"]) copy(path.join(root, n), n);
    for (const n of ["Project.toml", "Manifest.toml"]) copy(path.join(project, n), path.join("project", n));
    for (const n of ["packages", "artifacts"]) copy(path.join(depot, n), path.join("depot", n));
    Object.assign(env, {
      HOME: attemptIn,
      USERPROFILE: attemptIn,
      JULIA_LOAD_PATH: "@;@stdlib",
      JULIA_PROJECT: path.join(attemptIn, "project"),
      JULIA_DEPOT_PATH: attemptTmp + ";" + path.join(attemptIn, "depot"),
      JULIA_PKG_OFFLINE: "true",
      JULIA_NUM_THREADS: "2",
    });
  } else {
    for (const n of ["lib/R", "Library/bin", "share/zoneinfo"]) copy(path.join(root, n), n);
    Object.assign(env, {
      R_HOME: path.join(attemptIn, "lib/R"),
      TZDIR: path.join(attemptIn, "share/zoneinfo"),
      TZ: "UTC",
      R_USER: attemptTmp,
      R_LIBS_USER: attemptTmp,
    });
  }
  const exe = path.join(attemptIn, jl ? "bin/julia.exe" : "lib/R/bin/x64/Rterm.exe");
  const spec = buildWindowsSpawn({
    runtime,
    runtimeExe: exe,
    runtimeArgs: jl
      ? ["--startup-file=no", "--compiled-modules=no", "--compile=min"]
      : ["--vanilla", "--no-echo", "-f"],
    entrypointLogical,
    scriptArgs: [],
    attemptIn,
    attemptOut,
    attemptTmp,
    grant,
    helper,
    probe: report,
    env,
  });
  const result = await executeSandboxedOnce({ ...spec, runtimeInfo: { runtime, exe, version: "probe" } }, grant);
  console.log(
    result.sandbox.driver,
    result.exitCode,
    result.stdout.toString(),
    result.stderr.toString().slice(0, 2000),
  );
  assert.equal(result.exitCode, 0);
  assert.equal(connected, false);
  assert.match(result.stdout.toString(), /ACCESS_DENIED/);
  assert.match(result.stdout.toString(), /3\.14159265.*2\.09439510/);
} finally {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
