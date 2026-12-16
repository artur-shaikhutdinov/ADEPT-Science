import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildWindowsSpawn, probeWindowsSandbox } from "../packages/execution/src/sandbox-win.ts";
import { runSandboxedScriptOnce } from "../packages/execution/src/sandbox-runner.ts";
import { normalizeSandboxGrant } from "../packages/contracts/src/index.ts";

test("Windows launch uses one sorted, case-insensitive environment rooted in scratch", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT 203 проба "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spec = buildWindowsSpawn({
    runtime: "python", runtimeExe: "python.exe", runtimeArgs: [], entrypointLogical: "check.py",
    scriptArgs: [], attemptIn: path.join(dir, "in"), attemptOut: path.join(dir, "out"), attemptTmp: dir,
    grant: normalizeSandboxGrant({ network: "deny" }),
    env: { LocalAppData: "not-host", LOCALAPPDATA: "also-not-host", temp: "wrong", Mixed: "A=B" },
    helper: "sandbox.exe",
    probe: { platform: "win32", driver: "win-job-appcontainer", enforcedControls: [], degradedControls: [] },
  });
  const pairs = spec.args.filter((_, i) => spec.args[i - 1] === "--env");
  const keys = pairs.map(p => p.split("=")[0].toUpperCase());
  assert.deepEqual(keys, [...new Set(keys)].sort());
  for (const key of ["LOCALAPPDATA", "TEMP", "TMP"]) {
    const pair = pairs[keys.indexOf(key)];
    assert.equal(pair.slice(pair.indexOf("=") + 1), dir);
  }
  assert.ok(pairs.includes("Mixed=A=B"));
  assert.deepEqual(spec.env, {});
});

test("Windows Python and Node run with an AppContainer token probe and writable private temp", {
  skip: process.platform !== "win32", timeout: 90000,
}, async t => {
  const { report } = probeWindowsSandbox();
  assert.equal(report.driver, "win-job-appcontainer", JSON.stringify(report));
  assert.deepEqual(report.degradedControls, []);
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT AC 203 проба "));
  t.after(() => fs.rmSync(stagingRoot, { recursive: true, force: true }));
  const examples = {
    python: "import os,tempfile,json\nwith tempfile.TemporaryFile(dir=os.environ['TMP']) as f: f.write(b'ok')\nprint(json.dumps(os.environ['LOCALAPPDATA']))",
    node: "import fs from 'node:fs'; import path from 'node:path'; fs.writeFileSync(path.join(process.env.TEMP,'scratch.txt'),'ok'); console.log(JSON.stringify(process.env.LOCALAPPDATA))",
  };
  for (const runtime of ["python", "node"] as const) {
    const result = await runSandboxedScriptOnce({
      runtime, source: examples[runtime], inputJson: {}, stagingRoot,
      extraEnv: { LocalAppData: "wrong" }, grant: { network: "deny", timeoutMs: 25000 },
    });
    assert.equal(result.sandbox.driver, "win-job-appcontainer");
    assert.equal(result.exitCode, 0, result.stderr.toString());
    const local = JSON.parse(result.stdout.toString());
    assert.ok(local.toLowerCase().startsWith((stagingRoot + path.sep).toLowerCase()));
    assert.equal(fs.existsSync(local), false);
  }
});
