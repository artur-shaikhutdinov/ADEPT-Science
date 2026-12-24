import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import { isProcessAlive, ScriptSupervisor } from "../packages/execution/src/index.ts";
import { identifyChild, isSameProcess } from "../packages/execution/src/process-identity.ts";
import { Project } from "../packages/storage/src/index.ts";

type State = Record<string, unknown> & { pid: number };

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-reconcile-pid-"));
  const project = new Project(root);
  const sup = new ScriptSupervisor(project, root);
  t.after(async () => {
    await sup.cancelAllForHostStop(performance.now() + 10_000);
    project.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const stateFile = (id: string) => path.join(project.dir, "runtime", "attempts", id, "state.json");
  return {
    project,
    sup,
    readState: (id: string) => JSON.parse(fs.readFileSync(stateFile(id), "utf8")) as State,
    /** The state file that a killed host leaves behind for the attempt. */
    leaveState(id: string, state: State) {
      fs.mkdirSync(path.dirname(stateFile(id)), { recursive: true });
      fs.writeFileSync(stateFile(id), JSON.stringify(state));
    },
    /** Starts a run that lasts until it is ended. */
    startRun(id: string) {
      fs.writeFileSync(path.join(root, "slow.py"), "import time\ntime.sleep(60)\n");
      return sup.start({ attemptId: id, requestId: id, entrypointPath: "slow.py", runtime: "python" }).pid;
    },
    /** Journals a script run without an outcome. */
    journalRun(id: string) {
      const source = project.put(Buffer.from("print(1)"));
      const entrypoint = { logicalPath: "a.py", digest: source, size: 8, origin: "untracked" };
      const target = project.json({ id });
      project.commit({
        requestId: id,
        type: "RunRequested",
        data: {
          attempt: id,
          target,
          source,
          environment: target,
          snapshot: { schema: 1, entrypoint, inputs: [], git: null },
        },
      });
    },
    /** What the next host does when it opens the project. */
    reconcile: () => new ScriptSupervisor(project, root).reconcile(),
  };
}

/** A process that has nothing to do with any run. */
function startBystander(t: TestContext): number {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill("SIGKILL");
    await exited;
  });
  return child.pid!;
}

async function ends(pid: number): Promise<boolean> {
  for (let i = 0; i < 200 && isProcessAlive(pid); i++) await pause(50);
  return !isProcessAlive(pid);
}

test("reconcile leaves a process alone when the state file is from a build that recorded only its PID", async t => {
  const { project, leaveState, journalRun, reconcile } = setup(t);
  const pid = startBystander(t);
  journalRun("old");
  leaveState("old", { attemptId: "old", pid, state: "running", startedAt: new Date().toISOString() });

  assert.deepEqual(reconcile(), ["old"]);
  assert.equal(project.terminals.get("old")?.outcome, "unknown");
  await pause(300);
  assert.ok(isProcessAlive(pid), "the process still runs");
});

test("reconcile leaves a process alone when its recorded identity is unusable", async t => {
  const { project, leaveState, journalRun, reconcile } = setup(t);
  const pid = startBystander(t);
  const now = Date.now();
  const { platform } = process;
  const unusable = {
    text: "x",
    empty: {},
    // Any process of this century would fit.
    wide: { platform, spawnedFrom: 0, spawnedTo: now + 60_000 },
    backwards: { platform, spawnedFrom: now + 500, spawnedTo: now - 500 },
    boot: { platform, bootId: "another boot", startTicks: "1" },
    // It fits but for the OS, which is not named.
    untagged: { spawnedFrom: now - 500, spawnedTo: now + 500 },
  };
  for (const [id, identity] of Object.entries(unusable)) {
    journalRun(id);
    leaveState(id, { attemptId: id, pid, state: "running", process: identity });
  }

  assert.deepEqual(reconcile(), Object.keys(unusable));
  for (const id of Object.keys(unusable)) assert.equal(project.terminals.get(id)?.outcome, "unknown");
  await pause(300);
  assert.ok(isProcessAlive(pid), "the process still runs");
});

test("reconcile leaves a process alone that got the PID of a run later", async t => {
  const { project, startRun, readState, leaveState, journalRun, reconcile } = setup(t);
  startRun("real");
  // Everything as the supervisor wrote it, without the scope, which names the run by itself on Linux.
  const { scopeUnit: _, ...state } = readState("real");
  // On Windows and macOS a start time counts as the same within a second.
  await pause(2500);
  const pid = startBystander(t);
  journalRun("ended");
  leaveState("ended", { ...state, attemptId: "ended", pid });

  assert.ok(reconcile().includes("ended"));
  assert.equal(project.terminals.get("ended")?.outcome, "unknown");
  await pause(300);
  assert.ok(isProcessAlive(pid), "the process still runs");
});

test("reconcile leaves a process alone when another OS recorded its identity", async t => {
  const { project, leaveState, journalRun, reconcile } = setup(t);
  const spawnedFrom = Date.now();
  const pid = startBystander(t);
  const identity = identifyChild(pid, spawnedFrom);
  assert.ok(isSameProcess(pid, identity), "the identity fits the process");
  // Only the name of the OS is different now.
  const platform = process.platform === "darwin" ? "win32" : "darwin";
  journalRun("copied");
  leaveState("copied", { attemptId: "copied", pid, state: "running", process: { ...identity, platform } });

  assert.deepEqual(reconcile(), ["copied"]);
  assert.equal(project.terminals.get("copied")?.outcome, "unknown");
  await pause(300);
  assert.ok(isProcessAlive(pid), "the process still runs");
});

test("reconcile ends the process of a run that a dead host left behind", async t => {
  const { project, startRun, readState, leaveState, reconcile } = setup(t);
  const pid = startRun("left");
  const { scopeUnit: _, ...state } = readState("left");
  leaveState("left", state);
  assert.equal(state.pid, pid);
  assert.ok(isProcessAlive(pid));

  assert.deepEqual(reconcile(), ["left"]);
  assert.ok(await ends(pid), "the process of the run has ended");
  assert.equal(project.terminals.get("left")?.outcome, "unknown");
});
