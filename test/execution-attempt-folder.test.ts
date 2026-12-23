// The folder of a script run belongs to one attempt, also where the file system ignores case (Windows, macOS) or drops
// dots at the end of a name (Windows). The rule is the same on every OS, so these tests run everywhere.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { failureOf } from "../packages/contracts/src/index.ts";
import { isProcessAlive, ScriptSupervisor } from "../packages/execution/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT attempt folder "));
  const project = new Project(root);
  const sup = new ScriptSupervisor(project, root);
  t.after(async () => {
    // Runs are only left when a test has failed.
    if (sup.hasActive()) await Promise.all([...project.jobs.keys()].map(id => sup.cancel(id)));
    project.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const attempts = path.join(project.dir, "runtime", "attempts");
  let n = 0;
  const start = (attemptId: string, entrypointPath: string) =>
    sup.start({
      attemptId,
      requestId: `req-${n++}`,
      entrypointPath,
      args: [attemptId],
      runtime: "python",
      grant: { timeoutMs: 30_000, requireOsSandbox: false },
    });
  return { root, project, sup, attempts, start };
}

/** The failure code and details of a call that must be refused. */
function refusal(call: () => unknown) {
  try {
    call();
  } catch (error) {
    const { code, details } = failureOf(error);
    return { code, details };
  }
  return "not refused";
}

async function waitFor(what: string, done: () => boolean) {
  const deadline = Date.now() + 40_000;
  while (!done()) {
    assert.ok(Date.now() < deadline, "timed out: " + what);
    await pause(20);
  }
}

/** Every file and folder below `dir`, with the content of the files. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of (fs.readdirSync(dir, { recursive: true }) as string[]).sort()) {
    const file = path.join(dir, name);
    out[name] = fs.statSync(file).isDirectory() ? "(folder)" : fs.readFileSync(file, "utf8");
  }
  return out;
}

const SAME_FOLDER = ["run", "RUN", "Run.", "run.."];

test("a finished attempt keeps its folder when another ID leads to the same one", async t => {
  const { root, project, sup, attempts, start } = setup(t);
  fs.writeFileSync(path.join(root, "a.py"), "import sys\nprint('out of', sys.argv[1])\n");
  start("Run", "a.py");
  await waitFor("Run", () => !sup.hasActive());
  const log = sup.logs("Run").text;
  assert.equal(log.trim(), "out of Run");

  const files = tree(attempts);
  const events = project.events.length;
  for (const id of SAME_FOLDER) {
    assert.deepEqual(
      refusal(() => start(id, "a.py")),
      { code: "ATTEMPT_ACTIVE", details: { attemptId: id, existingAttemptId: "Run" } },
    );
  }
  assert.deepEqual(tree(attempts), files);
  assert.equal(project.events.length, events);
  assert.equal(sup.logs("Run").text, log);

  start("Run-2", "a.py");
  await waitFor("Run-2", () => !sup.hasActive());
  assert.equal(sup.logs("Run-2").text.trim(), "out of Run-2");
});

test("a running attempt keeps its folder when another ID leads to the same one", async t => {
  const { root, project, sup, attempts, start } = setup(t);
  fs.writeFileSync(
    path.join(root, "slow.py"),
    [
      "import os, sys, time",
      "print('up', flush=True)",
      "open('own.txt', 'w').write('own')",
      "print('ready', flush=True)",
      "end = time.time() + 20",
      "while time.time() < end and not os.path.exists('go'): time.sleep(0.02)",
      "print(sorted(os.listdir('.')))",
    ].join("\n") + "\n",
  );
  fs.writeFileSync(path.join(root, "other.py"), "open('other.txt', 'w').write('other')\n");
  start("Run", "slow.py");
  await waitFor("the script", () => sup.logs("Run").text.includes("ready"));

  const files = tree(attempts);
  const events = project.events.length;
  for (const id of SAME_FOLDER) {
    assert.deepEqual(
      refusal(() => start(id, "other.py")),
      { code: "ATTEMPT_ACTIVE", details: { attemptId: id, existingAttemptId: "Run" } },
    );
  }
  assert.deepEqual(tree(attempts), files);
  assert.equal(project.events.length, events);

  fs.writeFileSync(path.join(attempts, "Run", "out", "go"), "");
  await waitFor("Run", () => !sup.hasActive());
  const st = sup.status("Run");
  assert.equal(st.lifecycle, "completed", JSON.stringify(st.terminal));
  assert.deepEqual(
    st.terminal?.outputs?.map(o => o.logicalPath),
    ["go", "own.txt"],
  );
  assert.deepEqual(sup.logs("Run").text.trim().split(/\r?\n/), ["up", "ready", "['go', 'own.txt']"]);
});

/** Journals an attempt whose folder `run` has taken over, as an older build let it on Windows. */
function takenOver(project: Project, attempts: string, opts: { snapshot: boolean; ended: boolean; pid: number }) {
  const source = project.put(Buffer.from("print(1)"));
  const entrypoint = { logicalPath: "a.py", digest: source, size: 8, origin: "untracked" };
  project.commit({
    requestId: "Run/start",
    type: "RunRequested",
    data: {
      attempt: "Run",
      target: project.json({ k: 4 }),
      source,
      environment: project.json({ runtime: "test" }),
      ...(opts.snapshot ? { snapshot: { schema: 1, entrypoint, inputs: [], git: null } } : {}),
    },
  });
  if (opts.ended) {
    project.commit({
      requestId: "Run/chunk",
      type: "AttemptChunkCommitted",
      data: {
        attempt: "Run",
        stream: "stdout",
        chunkIndex: 0,
        byteOffset: 0,
        byteLength: 6,
        digest: project.put(Buffer.from("of Run")),
      },
    });
    project.commit({
      requestId: "Run/end",
      type: "AttemptTerminal",
      data: { attempt: "Run", outcome: "completed", exitCode: 0, signal: null, reason: "Exited cleanly" },
    });
  }
  const dir = path.join(attempts, "Run");
  fs.mkdirSync(path.join(dir, "in"), { recursive: true });
  fs.writeFileSync(path.join(dir, "in", "b.py"), "print(2)");
  fs.writeFileSync(path.join(dir, "spool.stdout"), "output of the other run");
  fs.writeFileSync(path.join(dir, "spool.stderr"), "errors of the other run");
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ attemptId: "run", pid: opts.pid, state: "running" }));
}

test("logs and status of an attempt whose folder was taken over come from the journal", t => {
  const { project, sup, attempts } = setup(t);
  takenOver(project, attempts, { snapshot: true, ended: true, pid: 0 });
  assert.equal(sup.logs("Run").text, "of Run");
  assert.equal(sup.logs("Run", "stderr").text, "");
  const st = sup.status("Run");
  assert.deepEqual([st.stdoutBytes, st.stderrBytes], [6, 0]);
});

for (const snapshot of [true, false]) {
  const kind = snapshot ? "script run" : "attempt that is not a script run";
  test(`reconcile of an unfinished ${kind} leaves the attempt that has its folder alone`, async t => {
    const { project, sup, attempts } = setup(t);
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
    takenOver(project, attempts, { snapshot, ended: false, pid: child.pid! });
    const files = tree(attempts);

    assert.deepEqual(sup.reconcile(), snapshot ? ["Run"] : []);
    assert.equal(project.terminals.get("Run")?.outcome, snapshot ? "unknown" : undefined);
    assert.deepEqual(tree(attempts), files);
    assert.ok(isProcessAlive(child.pid!), "the process of the other attempt still runs");
  });
}

test("odd attempt IDs run in a folder of their own, or are refused before anything is written", async t => {
  const { root, project, sup, attempts, start } = setup(t);
  fs.writeFileSync(path.join(root, "a.py"), "import sys\nprint('out of', sys.argv[1])\n");
  const ids = ["...", "two..", ".dot", "-dash"];
  // Before Windows 11 (build 22000) these are devices in every folder.
  if (process.platform !== "win32" || Number(os.release().split(".")[2]) >= 22_000) {
    ids.push("NUL", "nul.txt", "con", "COM1", "aux.x");
  }
  // Windows reads `solo.` in the middle of a path as `solo`, so the run could not start.
  if (process.platform === "win32") {
    assert.deepEqual(
      refusal(() => start("solo.", "a.py")),
      { code: "INVALID_REQUEST", details: { attemptId: "solo." } },
    );
    assert.deepEqual(tree(attempts), {});
    assert.equal(project.events.length, 0);
  } else ids.push("solo.");

  for (const id of ids) start(id, "a.py");
  await waitFor("the runs", () => !sup.hasActive());
  for (const id of ids) {
    const st = sup.status(id);
    assert.equal(st.lifecycle, "completed", id + ": " + JSON.stringify(st.terminal));
    assert.equal(sup.logs(id).text.trim(), "out of " + id);
  }
  assert.deepEqual(fs.readdirSync(attempts).sort(), [...ids].sort());
});
