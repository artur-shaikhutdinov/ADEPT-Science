import childProcess, { type SpawnSyncReturns } from "node:child_process";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { probeWindowsSandbox, resetWinSandboxCache } from "../packages/execution/src/sandbox-win.ts";

type Launch = { args: string[]; timeout: number };
type Answer = { status: number | null; stdout?: string; stderr?: string; timedOut?: boolean };

const PROFILE_OK: Answer = { status: 0, stdout: '{"jobObject":true,"appContainer":true,"appContainerError":""}' };
const PYTHON_OK: Answer = { status: 0, stdout: "AC_OK" };
const TIMED_OUT: Answer = { status: null, timedOut: true };

/** Replaces the helper program with scripted answers, one per launch, and records how the probe launched it. */
function scriptHelper(t: TestContext, answers: Answer[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-probe-test-"));
  const helper = path.join(dir, "helper.exe");
  const python = path.join(dir, "py", "python.exe");
  fs.writeFileSync(helper, "");
  const before = { ADEPT_WIN_SANDBOX: process.env.ADEPT_WIN_SANDBOX, ADEPT_PYTHON: process.env.ADEPT_PYTHON };
  process.env.ADEPT_WIN_SANDBOX = helper;
  process.env.ADEPT_PYTHON = python;

  const launches: Launch[] = [];
  const mocked = t.mock.method(
    childProcess,
    "spawnSync",
    (command: string, args: string[], options?: { timeout?: number }) => {
      assert.equal(command, helper);
      launches.push({ args, timeout: options?.timeout ?? Infinity });
      const answer = answers.shift();
      assert.ok(answer, "unexpected helper launch: " + args.join(" "));
      return {
        pid: 1,
        output: [],
        stdout: answer.stdout ?? "",
        stderr: answer.stderr ?? "",
        status: answer.status,
        signal: answer.timedOut ? "SIGTERM" : null,
        ...(answer.timedOut ? { error: Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" }) } : {}),
      } satisfies SpawnSyncReturns<string>;
    },
  );
  syncBuiltinESMExports();
  resetWinSandboxCache();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
    resetWinSandboxCache();
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const grantsPython = (l: Launch) => l.args.some((a, i) => l.args[i - 1] === "--ro" && a === path.dirname(python));
  return { launches, grantsPython, left: () => answers.length };
}

test("a Python probe that timed out is not proof, and the next call probes again", t => {
  const helper = scriptHelper(t, [PROFILE_OK, TIMED_OUT, PROFILE_OK, PYTHON_OK]);

  const slow = probeWindowsSandbox().report;
  assert.equal(slow.driver, "win-job");
  for (const control of ["fs-ro-inputs", "fs-staging-only", "net-deny"] as const) {
    assert.ok(!slow.enforcedControls.includes(control), control + " was not proven");
    assert.match(slow.degradedControls.find(d => d.control === control)?.reason ?? "", /timed out/);
  }

  assert.equal(probeWindowsSandbox().report.driver, "win-job-appcontainer");
  assert.equal(probeWindowsSandbox().report.driver, "win-job-appcontainer");
  assert.equal(helper.left(), 0);
  assert.equal(helper.launches.length, 4, "a proven answer is kept");
});

test("the helper's own time limit (exit code 124) is a timeout too", t => {
  scriptHelper(t, [PROFILE_OK, { status: 124 }, PROFILE_OK, PYTHON_OK]);
  assert.equal(probeWindowsSandbox().report.driver, "win-job");
  assert.equal(probeWindowsSandbox().report.driver, "win-job-appcontainer");
});

test("a helper that did not answer in time does not leave the host without a sandbox", t => {
  scriptHelper(t, [TIMED_OUT, PROFILE_OK, PYTHON_OK]);
  const slow = probeWindowsSandbox();
  assert.equal(slow.helper, null);
  assert.equal(slow.report.driver, "none");
  assert.equal(probeWindowsSandbox().report.driver, "win-job-appcontainer");
});

test("the Python folder is granted only when Python cannot run without it", t => {
  const helper = scriptHelper(t, [PROFILE_OK, PYTHON_OK]);
  assert.equal(probeWindowsSandbox().report.driver, "win-job-appcontainer");
  assert.equal(helper.launches.filter(helper.grantsPython).length, 0);
});

test("a first grant has its own limit, because Windows rewrites the ACL of every file", t => {
  const helper = scriptHelper(t, [PROFILE_OK, { status: 1, stderr: "PermissionError" }, PYTHON_OK]);
  assert.equal(probeWindowsSandbox().report.driver, "win-job-appcontainer");
  const [, plain, granting] = helper.launches;
  assert.ok(!helper.grantsPython(plain));
  assert.ok(helper.grantsPython(granting));
  assert.ok(granting.timeout >= plain.timeout + 60_000, `grant limit ${granting.timeout} ms`);
});

test("a first grant that timed out is tried again and never reported as isolation", t => {
  const denied: Answer = { status: 1, stderr: "PermissionError" };
  scriptHelper(t, [PROFILE_OK, denied, TIMED_OUT, PROFILE_OK, denied, PYTHON_OK]);
  assert.equal(probeWindowsSandbox().report.driver, "win-job");
  assert.equal(probeWindowsSandbox().report.driver, "win-job-appcontainer");
});

test("a real failure of the Python probe is kept with its reason", t => {
  const denied: Answer = { status: 1, stderr: "AppContainer token required" };
  const helper = scriptHelper(t, [PROFILE_OK, denied, denied]);
  for (let i = 0; i < 2; i++) {
    const { report } = probeWindowsSandbox();
    assert.equal(report.driver, "win-job");
    assert.equal(report.degradedControls[0].reason, "AppContainer token required");
  }
  assert.equal(helper.launches.length, 3);
});

test(
  "simultaneous launches do not destroy the shared AppContainer profile",
  { skip: process.platform !== "win32", timeout: 90_000 },
  async t => {
    const { helper } = probeWindowsSandbox();
    t.after(() => resetWinSandboxCache());
    assert.ok(helper);
    // Threads, not async spawns: one thread starts its children milliseconds apart, which hides the race.
    const source = `
      const { spawnSync } = require("node:child_process");
      const { parentPort, workerData } = require("node:worker_threads");
      const { helper, start } = workerData;
      const turn = new Int32Array(start);
      const failed = [];
      for (let round = 1; round <= 40; round++) {
        if (Atomics.add(turn, 1, 1) + 1 === 8 * round) { Atomics.store(turn, 0, round); Atomics.notify(turn, 0); }
        else while (Atomics.load(turn, 0) < round) Atomics.wait(turn, 0, round - 1, 1000);
        const r = spawnSync(helper, ["--probe"], { encoding: "utf8", windowsHide: true });
        if (r.status !== 0 || !JSON.parse(r.stdout).appContainer) failed.push(r.stdout + r.stderr);
      }
      parentPort.postMessage(failed);
    `;
    const start = new SharedArrayBuffer(8);
    const failed = await Promise.all(
      Array.from(
        { length: 8 },
        () =>
          new Promise<string[]>((resolve, reject) => {
            const worker = new Worker(source, { eval: true, workerData: { helper, start } });
            worker.once("message", resolve);
            worker.once("error", reject);
          }),
      ),
    );
    assert.deepEqual(failed.flat(), []);
  },
);
