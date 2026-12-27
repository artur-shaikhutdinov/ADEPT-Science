// @story US-127
// A project can come from somebody else. Opening it must not delete, change or end anything outside it, whatever its
// journal and the files in `.adept` say.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { HostServer } from "../apps/server/src/host.ts";
import { ThreadStore } from "../apps/server/src/threads.ts";
import { ATTEMPT_ID_MAX, validateScriptRunSpec } from "../packages/contracts/src/index.ts";
import { isProcessAlive, loadRunKey, ScriptSupervisor } from "../packages/execution/src/index.ts";
import { identifyChild } from "../packages/execution/src/process-identity.ts";
import { runProof } from "../packages/execution/src/run-proof.ts";
import { materializeMcpConfig } from "../packages/harness/src/workspace-assets.ts";
import { Project } from "../packages/storage/src/index.ts";
import { leaveState, proofFor } from "./run-state.ts";

const CLEANED = ["in", "tmp", "electron-runtime"];

/** A folder for one test, with the project `proj` and, outside it, `victim`, which has all that reconcile() deletes. */
function setup(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-foreign-"));
  const opened: Project[] = [];
  const users: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const end of users) await end();
    for (const project of opened) project.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const open = (root: string) => {
    const project = new Project(root);
    opened.push(project);
    return project;
  };
  const root = path.join(base, "proj");
  const project = open(root);
  const attempts = path.join(project.dir, "runtime", "attempts");
  const victim = path.join(base, "victim");
  const thesis = (dir: string) => path.join(victim, dir, "thesis.txt");
  for (const dir of CLEANED) {
    fs.mkdirSync(path.join(victim, dir), { recursive: true });
    fs.writeFileSync(thesis(dir), "years of work");
  }
  return {
    base,
    root,
    open,
    project,
    attempts,
    victim,
    /** Ends what uses the folder, before it is deleted. */
    atEnd: (end: () => Promise<void>) => void users.push(end),
    /** Which files of the victim are left. */
    left: () => CLEANED.filter(dir => fs.existsSync(thesis(dir))),
    /** Journals a script run without an outcome, as a host that was killed leaves it. */
    journalRun(attempt: string) {
      const source = project.put(Buffer.from("print(1)"));
      const target = project.json({ attempt });
      const entrypoint = { logicalPath: "a.py", digest: source, size: 8, origin: "untracked" };
      const snapshot = { schema: 1, entrypoint, inputs: [], git: null };
      const data = { attempt, target, source, environment: target, snapshot };
      project.commit({ requestId: "run/" + attempt, type: "RunRequested", data });
    },
    /** What a host does when it opens the project. */
    reconcile: (runKey?: Buffer) => new ScriptSupervisor(project, root, runKey).reconcile(),
  };
}

function link(target: string, place: string) {
  fs.mkdirSync(path.dirname(place), { recursive: true });
  // On Windows a junction, which every user can make.
  fs.symlinkSync(target, place, "junction");
}

/** Makes `place` another name of `file`. Windows allows a link to a file only to some users; a hard link shows the same. */
function linkFile(file: string, place: string) {
  fs.mkdirSync(path.dirname(place), { recursive: true });
  if (process.platform === "win32") fs.linkSync(file, place);
  else fs.symlinkSync(file, place);
}

/** A process that no run has started, and everything that a state file can say about it. */
function startBystander(t: TestContext) {
  const spawnedFrom = Date.now();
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
  return { child, claim: { pid: child.pid!, process: identifyChild(child.pid!, spawnedFrom) } };
}

async function assertStillRuns(child: ChildProcess) {
  await pause(500);
  assert.deepEqual([child.exitCode, child.signalCode], [null, null], "the process still runs");
}

function writeState(folder: string, state: object) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "state.json"), JSON.stringify(state));
}

test("an attempt ID that leads out of the project: only the journal says that the run is unknown", async t => {
  const { root, project, victim, left, journalRun, reconcile } = setup(t);
  const attemptId = "../../../../victim";
  const { child, claim } = startBystander(t);
  const state = { attemptId, state: "running", ...claim };
  writeState(victim, state);
  journalRun(attemptId);
  fs.writeFileSync(path.join(victim, "spool.stdout"), "private");
  assert.equal(new ScriptSupervisor(project, root).logs(attemptId).text, "");

  assert.deepEqual(reconcile(), [attemptId]);
  assert.equal(project.terminals.get(attemptId)?.outcome, "unknown");
  assert.deepEqual(left(), CLEANED);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(victim, "state.json"), "utf8")), state);
  assert.deepEqual(fs.readdirSync(victim).sort(), [...CLEANED, "spool.stdout", "state.json"].sort());
  await assertStillRuns(child);
});

test("reconcile takes every attempt ID, and touches the folders only of those that a run can have", t => {
  const { base, project, attempts, left, journalRun, reconcile } = setup(t);
  const long = "a".repeat(ATTEMPT_ID_MAX);
  const plain = ["R1", "a.b_c-d", "...", long];
  const bad = [".", "..", "a/b", "a\\b", path.join(base, "victim"), "a\0b", "é", "a b", "C:x", long + "a"];
  const spec = (attemptId: string) => validateScriptRunSpec({ attemptId, requestId: "r", entrypointPath: "a.py" });
  for (const id of plain) assert.equal(spec(id).attemptId, id);
  for (const id of bad) assert.throws(() => spec(id), /attemptId/, id);
  // Below `attempts` for "a/b", in it for ".", and next to it for "..".
  const places = [["a", "b"], ["."], [".."]].map(parts => path.join(attempts, ...parts, "in"));
  for (const place of places) fs.mkdirSync(place, { recursive: true });
  const own = plain.slice(0, 2).map(id => path.join(attempts, id, "in"));
  for (const place of own) fs.mkdirSync(place, { recursive: true });
  for (const id of [...plain, ...bad]) journalRun(id);

  assert.deepEqual(reconcile(), [...plain, ...bad]);
  for (const id of [...plain, ...bad]) assert.equal(project.terminals.get(id)?.outcome, "unknown", id);
  assert.deepEqual(left(), CLEANED);
  for (const place of places) assert.ok(fs.existsSync(place), place);
  for (const place of own) assert.ok(!fs.existsSync(place), place);
  assert.deepEqual(reconcile(), []);
});

test("links in the folders of the runs do not lead the deletion out of the project", async t => {
  const cases: Record<string, (s: ReturnType<typeof setup>) => void> = {
    "the attempt folder": s => link(s.victim, path.join(s.attempts, "victim")),
    attempts: s => link(s.base, s.attempts),
    runtime: s => {
      // Here the link has to have a folder `attempts`.
      fs.mkdirSync(path.join(s.base, "attempts"));
      fs.renameSync(s.victim, path.join(s.base, "attempts", "victim"));
      link(s.base, path.dirname(s.attempts));
    },
    "the folders in it": s => {
      for (const dir of CLEANED) link(path.join(s.victim, dir), path.join(s.attempts, "victim", dir));
    },
    "a folder further in": s => {
      for (const dir of CLEANED) link(path.join(s.victim, dir), path.join(s.attempts, "victim", dir, "deep", "er"));
    },
  };
  for (const [name, plant] of Object.entries(cases)) {
    await t.test(name, t => {
      const s = setup(t);
      const moved = name === "runtime" ? path.join(s.base, "attempts", "victim") : s.victim;
      s.journalRun("victim");
      plant(s);
      const state = { attemptId: "victim", state: "running", pid: 0 };
      const inProject = name.startsWith("the folders") || name.startsWith("a folder");
      if (!inProject) writeState(moved, state);

      assert.deepEqual(s.reconcile(), ["victim"]);
      assert.equal(s.project.terminals.get("victim")?.outcome, "unknown");
      for (const dir of CLEANED) {
        assert.equal(fs.readFileSync(path.join(moved, dir, "thesis.txt"), "utf8"), "years of work");
        if (inProject)
          assert.ok(!fs.existsSync(path.join(s.attempts, "victim", dir)), "the folder in the project is gone");
      }
      if (!inProject) assert.deepEqual(JSON.parse(fs.readFileSync(path.join(moved, "state.json"), "utf8")), state);
    });
  }
});

test("a file that is written in one step does not go through a link under its temporary name", t => {
  const { base, root, project, attempts, journalRun, reconcile } = setup(t);
  const outside = path.join(base, "outside.txt");
  fs.writeFileSync(outside, "mine");
  const untouched = (what: string) => assert.equal(fs.readFileSync(outside, "utf8"), "mine", what);

  journalRun("R1");
  writeState(path.join(attempts, "R1"), { attemptId: "R1", state: "running", pid: 0 });
  linkFile(outside, path.join(attempts, "R1", "state.json.tmp"));
  assert.deepEqual(reconcile(), ["R1"]);
  untouched("state.json");
  assert.equal(JSON.parse(fs.readFileSync(path.join(attempts, "R1", "state.json"), "utf8")).state, "unknown");

  // Without threads.json the store writes one as soon as the project opens.
  linkFile(outside, path.join(project.dir, "threads.json.tmp"));
  const [thread] = new ThreadStore(project.projectId, project.dir).list();
  untouched("threads.json");
  assert.equal(new ThreadStore(project.projectId, project.dir).list()[0].threadId, thread.threadId);

  linkFile(outside, path.join(project.dir, "mcp.json"));
  materializeMcpConfig(root, null);
  untouched("mcp.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(project.dir, "mcp.json"), "utf8")), { mcpServers: {} });
});

test(
  "an index that is a link to another database is not emptied",
  { skip: process.platform === "win32" && "Windows allows a link to a file only to some users" },
  t => {
    const { base, atEnd } = setup(t);
    const file = path.join(base, "other.sqlite");
    const other = new DatabaseSync(file);
    atEnd(async () => other.close());
    other.exec("CREATE TABLE timeline(seq INTEGER PRIMARY KEY, kind TEXT, request TEXT UNIQUE)");
    other.exec("INSERT INTO timeline VALUES (1, 'mine', 'a')");
    const root = path.join(base, "linked");
    linkFile(file, path.join(root, ".adept", "index.sqlite"));

    assert.throws(() => new Project(root), /has a link: .*index\.sqlite/);
    assert.equal(other.prepare("SELECT COUNT(*) AS n FROM timeline").get()?.n, 1);
    assert.deepEqual(
      other
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map(row => row.name),
      ["timeline"],
    );
  },
);

test("a state file ends no process that this host did not start in this project", async t => {
  const { project, attempts, journalRun, reconcile } = setup(t);
  const { child, claim } = startBystander(t);
  const key = Buffer.alloc(32, 1);
  const { projectId } = project;
  const projectDir = fs.realpathSync.native(project.dir);
  const proofs: Record<string, unknown> = {
    none: undefined,
    text: "x",
    object: {},
    "other-host": runProof(Buffer.alloc(32, 2), { projectDir, projectId, attemptId: "other-host", ...claim }),
    "other-folder": runProof(key, { projectDir: projectDir + "2", projectId, attemptId: "other-folder", ...claim }),
    "other-project": runProof(key, { projectDir, projectId: "p", attemptId: "other-project", ...claim }),
    "other-attempt": runProof(key, { projectDir, projectId, attemptId: "none", ...claim }),
    "other-pid": runProof(key, { projectDir, projectId, attemptId: "other-pid", ...claim, pid: claim.pid + 1 }),
    "other-process": runProof(key, { projectDir, projectId, attemptId: "other-process", pid: claim.pid }),
    "other-scope": runProof(key, { projectDir, projectId, attemptId: "other-scope", ...claim, scopeUnit: "s" }),
  };
  for (const [attemptId, proof] of Object.entries(proofs)) {
    journalRun(attemptId);
    writeState(path.join(attempts, attemptId), { attemptId, state: "running", ...claim, proof });
  }
  assert.deepEqual(reconcile(key), Object.keys(proofs));
  await assertStillRuns(child);

  // The same claim with the right proof: so it was the proof that was missing above.
  journalRun("own");
  leaveState(project, { attemptId: "own", state: "running", ...claim }, key);
  const exited = once(child, "exit");
  assert.deepEqual(reconcile(key), ["own"]);
  await exited;
  // From now on the PID can belong to another program, so nothing about the process stays.
  const { finishedAt, ...state } = JSON.parse(fs.readFileSync(path.join(attempts, "own", "state.json"), "utf8"));
  assert.ok(Date.parse(finishedAt));
  assert.deepEqual(state, { attemptId: "own", state: "unknown", pid: claim.pid });
});

test("a run with a damaged state file is unknown, and the log says that its process may still be there", t => {
  const { attempts, journalRun, reconcile } = setup(t);
  const log = t.mock.method(console, "error", () => {});
  journalRun("gone");
  journalRun("damaged");
  fs.mkdirSync(path.join(attempts, "damaged"), { recursive: true });
  fs.writeFileSync(path.join(attempts, "damaged", "state.json"), '{"attemptId":"dam');
  assert.deepEqual(reconcile(), ["gone", "damaged"]);
  assert.equal(log.mock.callCount(), 1);
  assert.match(String((log.mock.calls[0].arguments as unknown[])[0]), /RUN_STATE_DAMAGED .*damaged.state\.json/);
});

test("a copy of a project does not end the run of the original", async t => {
  const { base, root, project, open, atEnd } = setup(t);
  const key = loadRunKey(path.join(base, "run.key"));
  const sup = new ScriptSupervisor(project, root, key);
  atEnd(() => sup.cancelAllForHostStop(performance.now() + 10_000));
  fs.writeFileSync(path.join(root, "slow.py"), "import time\ntime.sleep(60)\n");
  const { pid } = sup.start({ attemptId: "live", requestId: "live", entrypointPath: "slow.py", runtime: "python" });

  const copy = path.join(base, "copy");
  // The databases are locked, and the copy makes its own.
  fs.cpSync(root, copy, { recursive: true, filter: file => !/\.sqlite(-\w+)?$/.test(file) });
  const second = open(copy);
  assert.deepEqual(new ScriptSupervisor(second, copy, key).reconcile(), ["live"]);
  assert.equal(second.terminals.get("live")?.outcome, "unknown");
  await pause(500);
  assert.ok(isProcessAlive(pid), "the run goes on");
  assert.equal(project.terminals.get("live"), undefined);
});

test("the key of a host stays the same, is only for the user, and a broken one is replaced", t => {
  const { base } = setup(t);
  const file = path.join(base, "run.key");
  const key = loadRunKey(file);
  assert.equal(key.length, 32);
  assert.deepEqual(loadRunKey(file), key);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  for (const broken of ["", "x", "x".repeat(64), key.toString("hex").slice(2)]) {
    fs.writeFileSync(file, broken);
    const next = loadRunKey(file);
    assert.equal(next.length, 32);
    assert.notDeepEqual(next, key);
    assert.deepEqual(loadRunKey(file), next);
  }
  const reported = t.mock.method(console, "error", () => {});
  assert.equal(loadRunKey(path.join(base, "none", "run.key")).length, 32);
  assert.match(String(reported.mock.calls[0]?.arguments[0]), /key for script runs was not saved/);
});

test("the next host ends a run that a dead host left behind, and opens a project with a foreign journal", async t => {
  const { base, root, project, left, journalRun, atEnd } = setup(t);
  const hostDir = path.join(base, "host");
  const { child, claim } = startBystander(t);
  // The first host has made its key, and is gone.
  await new HostServer(hostDir).close();
  const key = loadRunKey(path.join(hostDir, "run.key"));
  journalRun("own");
  leaveState(project, { attemptId: "own", state: "running", ...claim }, key);
  journalRun("../../../../victim");
  project.close();

  const host = new HostServer(hostDir);
  atEnd(() => host.close());
  const exited = once(child, "exit");
  const rt = host.openProject(root);
  await exited;
  assert.deepEqual(
    [...rt.project.terminals].map(([id, end]) => [id, end.outcome]),
    [
      ["own", "unknown"],
      ["../../../../victim", "unknown"],
    ],
  );
  assert.deepEqual(left(), CLEANED);

  // What this host starts, the next one could end in the same way.
  fs.writeFileSync(path.join(root, "slow.py"), "import time\ntime.sleep(60)\n");
  rt.supervisor.start({ attemptId: "new", requestId: "new", entrypointPath: "slow.py", runtime: "python" });
  const file = path.join(rt.project.dir, "runtime", "attempts", "new", "state.json");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual([state.state, state.proof], ["running", proofFor(rt.project, state, key)]);
});
