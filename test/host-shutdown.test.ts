// What a host leaves behind when it stops: in the process, in the project and in its lock.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { Zotero } from "../apps/server/src/zotero.ts";
import type { ServiceError } from "../packages/contracts/src/index.ts";
import { probeSandbox, ScriptSupervisor } from "../packages/execution/src/index.ts";
import { WatchedProcess } from "./watched-process.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { LogJobs } from "../src/jobs.ts";

type TestContext = { after: (fn: () => unknown) => void };

function tempDir(t: TestContext): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-host-shutdown-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 }));
  return base;
}

test("close() writes what the streams still hold and stops their notifications", async t => {
  const base = tempDir(t);
  const root = path.join(base, "proj");
  const server = new HostServer(path.join(base, "host"));
  await server.listen();
  const { streams } = server.openProject(root);
  let notified = 0;
  streams.subscribe("wire-s1", () => notified++);
  const line = "x".repeat(99) + "\n";
  for (let i = 0; i < 2000; i++) streams.append("wire-s1", line);

  await server.close();
  assert.equal(fs.statSync(path.join(root, ".adept", "streams", "wire-s1.log")).size, 2000 * line.length);
  const atClose = notified;
  await pause(200);
  assert.equal(notified, atClose, "no subscriber is called after close()");
});

test("close() releases the host lock when the Zotero store fails to close", async t => {
  const hostDir = path.join(tempDir(t), "host");
  const server = new HostServer(hostDir);
  const close = Zotero.prototype.close;
  const failing = mock.method(Zotero.prototype, "close", function (this: Zotero) {
    close.call(this);
    throw new Error("disk I/O error");
  });
  await server.close();
  assert.equal(failing.mock.callCount(), 1);
  failing.mock.restore();

  const next = new HostServer(hostDir);
  await next.close();
});

/** The timers that keep the process alive. */
const activeTimers = () => process.getActiveResourcesInfo().filter(name => name === "Timeout").length;

for (const method of ["harness.conformance.run", "harness.live.probe"]) {
  test(`${method} leaves no timer that keeps the process alive`, async t => {
    const before = activeTimers();
    const base = tempDir(t);
    const hostDir = path.join(base, "host");
    const server = new HostServer(hostDir);
    t.after(() => server.close());
    await server.listen();
    const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
    t.after(() => client.close());
    const { projectId } = server.openProject(path.join(base, "proj"));
    await client.request("harness.profile.register", {
      profile: {
        id: "acp:mock",
        name: "Mock ACP",
        builtin: false,
        tier: "experimental",
        transport: "acp",
        executable: process.execPath,
        arguments: [MOCK_ACP_SCRIPT],
        envRefs: [],
      },
    });
    const answer = await client.requestByName<{
      diagnostic: { conformancePassed?: boolean; liveVerified?: boolean };
    }>(method, { profileId: "acp:mock", timeoutMs: 60_000 }, { projectId });
    const { conformancePassed, liveVerified } = answer.diagnostic;
    assert.equal(method === "harness.live.probe" ? liveVerified : conformancePassed, true, JSON.stringify(answer));
    client.close();
    await server.close();
    // Closing an agent may take a few seconds; the timers under test run for 45 s and 60 s.
    for (let i = 0; i < 50 && activeTimers() > before; i++) await pause(200);
    assert.ok(activeTimers() <= before, `${activeTimers() - before} timers left`);
  });
}

const isActive = (err: ServiceError) => err.failure?.code === "ATTEMPT_ACTIVE";

/** Commits result `R0`, whose script ends when the test creates the file `go` next to its input file. */
function seedWaitingScript(root: string) {
  const project = new Project(root);
  const source = project.put(
    Buffer.from(`import fs from "node:fs";
import path from "node:path";
const go = path.join(path.dirname(process.env.ADEPT_INPUT_JSON), "go");
const timer = setInterval(() => {
  if (!fs.existsSync(go)) return;
  clearInterval(timer);
  console.log(3.14);
}, 20);
`),
  );
  const target = project.json({ k: 4 });
  const environment = project.json({ runtime: "node", version: process.version });
  project.commit({
    requestId: "R0/run",
    type: "RunRequested",
    data: { attempt: "R0", target, source, environment },
  });
  project.finishV2("R0/finish", {
    schema: 2,
    attempt: { attemptId: "R0", inputRevision: target, source, environment },
    bindingId: "oscillator.period",
    sourceDigest: source,
    environmentDigest: environment,
    inputDigests: {},
    primaryArtifactId: "T",
    artifacts: [
      {
        artifactSchemaVersion: 2,
        artifactId: "T",
        kind: "quantity",
        label: "T",
        unit: "s",
        value: 3.14,
        digest: project.put(Buffer.from("3.14")),
      },
    ],
    execution: {
      engineId: "adept.script.node",
      engineVersion: process.version,
      entrypoint: "wait.mjs",
      sourceDigest: source,
      environmentDigest: environment,
    },
    reproducibility: {
      criterion: "numerical",
      atol: 1e-9,
      rtol: 1e-9,
      conditions: ["deterministic_local"],
      environmentDigest: environment,
      seeds: {},
      knownNondeterminism: [],
    },
    checks: [{ name: "reference", criterion: "absolute error", observed: 0, passed: true }],
  });
  project.close();
}

/** The folder of the rerun in progress, or undefined: it is removed right before the result is saved. */
function rerunFolder(root: string): string | undefined {
  const dir = path.join(root, ".adept", "runtime", "rerun");
  const name = fs.existsSync(dir) ? fs.readdirSync(dir)[0] : undefined;
  return name && path.join(dir, name);
}

async function until(what: string, done: () => unknown) {
  for (let i = 0; i < 600; i++) {
    if (done()) return;
    await pause(50);
  }
  assert.fail("Timed out: " + what);
}

async function openHost(hostDir: string, root: string) {
  const server = new HostServer(hostDir);
  await server.listen();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  const { projectId } = await client.request("host.projects.open", { root });
  return { server, client, projectId };
}

test("a host with a running rerun refuses to stop or to close the project", async t => {
  if (probeSandbox().driver === "none") return t.skip("no OS sandbox on this host");
  const base = tempDir(t);
  const root = path.join(base, "proj");
  seedWaitingScript(root);
  const { server, client, projectId } = await openHost(path.join(base, "host"), root);
  const rerun = client.request("project.rerunVerify", { attemptId: "R0" }, { projectId });
  // Kept for later, so that a failure before the end of the test is not an unhandled rejection.
  rerun.catch(() => {});
  try {
    await until("the script starts", () => rerunFolder(root));
    await assert.rejects(client.request("host.projects.close", { projectId }), isActive);
    await assert.rejects(client.request("host.shutdown"), isActive);
    fs.writeFileSync(path.join(rerunFolder(root)!, "in", "go"), "");
    assert.equal((await rerun).passed, true);

    // A failed request releases the project too.
    await assert.rejects(client.request("project.rerunVerify", { attemptId: "none" }, { projectId }));
    assert.deepEqual(await client.request("host.projects.close", { projectId }), { closed: projectId });
  } finally {
    client.close();
    await server.close();
  }
});

test("an oscillator run keeps its project open, whether it is named by ID or by root", async t => {
  const base = tempDir(t);
  const root = path.join(base, "proj");
  const { server, client, projectId } = await openHost(path.join(base, "host"), root);
  try {
    for (const [attemptId, id] of [
      ["A", projectId],
      ["B", root],
    ]) {
      // The host reads the requests of one connection in order, so the run has started when it sees the second one.
      const run = client.request("science.oscillator.run", { attemptId, stiffnessNm: 4 }, { projectId: id });
      run.catch(() => {});
      await assert.rejects(client.request("host.projects.close", { projectId }), isActive);
      await run;
    }
    await client.request("host.projects.close", { projectId });
  } finally {
    client.close();
    await server.close();
  }
});

test("a rerun that outlives its host does not damage the journal of the next host", async t => {
  if (probeSandbox().driver === "none") return t.skip("no OS sandbox on this host");
  const base = tempDir(t);
  const root = path.join(base, "proj");
  seedWaitingScript(root);
  const old = await openHost(path.join(base, "host"), root);
  old.client.request("project.rerunVerify", { attemptId: "R0" }, { projectId: old.projectId }).catch(() => {});
  await until("the script starts", () => rerunFolder(root));
  // host.shutdown refuses now; close() is what is left when a host stops in another way.
  old.client.close();
  await old.server.close();

  const next = await openHost(path.join(base, "host"), root);
  try {
    const review = (reviewId: string) =>
      next.client.request(
        "review.record",
        { reviewId, attempt: "R0", reviewerProfileId: "human", verdict: "approve", summary: "ok", objections: [] },
        { projectId: next.projectId },
      );
    await review("during");
    fs.writeFileSync(path.join(rerunFolder(root)!, "in", "go"), "");
    await until("the old rerun ends", () => !rerunFolder(root));
    await review("after");
  } finally {
    next.client.close();
    await next.server.close();
  }

  const project = new Project(root);
  const types = project.events.map(e => e.type);
  project.close();
  assert.deepEqual(types.slice(2), ["AdversarialReviewRecorded", "AdversarialReviewRecorded"]);
});

const HOST_STOPPED = "Cancelled because the host stopped";

/** Opens `root` and starts a run that prints one line and then sleeps; returns once the host has the line. */
async function startSleepingRun(server: HostServer, root: string, attemptId: string) {
  const rt = server.openProject(root);
  fs.writeFileSync(path.join(root, "sleep.py"), "import time\nprint('STARTED', flush=True)\ntime.sleep(30)\n");
  const { pid } = rt.supervisor.start({
    attemptId,
    requestId: `${attemptId}/start`,
    entrypointPath: "sleep.py",
    runtime: "python",
    grant: { timeoutMs: 30_000 },
  });
  await until("the script prints", () => rt.supervisor.logs(attemptId).text.includes("STARTED"));
  return { rt, run: new WatchedProcess(pid) };
}

/** What the journal of `root` says about the end of `attemptId`; no host may have the project open. */
function readAttempt(root: string, attemptId: string) {
  const project = new Project(root);
  try {
    const { outcome, reason } = project.terminals.get(attemptId) ?? {};
    // Only stdout: Python itself can complain on stderr, as it does in the Windows sandbox of the CI runner.
    const chunks = (project.chunks.get(attemptId) ?? []).filter(c => c.stream === "stdout");
    const output = chunks.map(c => project.bytes(c.digest).toString("utf8")).join("");
    return { outcome, reason, output: output.trim() };
  } finally {
    project.close();
  }
}

/** Makes the runs survive every signal of the host; returns the signals sent: [attempt, forced]. */
function ignoreSignals() {
  const sent: [string, boolean][] = [];
  type Target = { terminateTree: (run: { attemptId: string }, force?: boolean) => void };
  const stub = mock.method(
    ScriptSupervisor.prototype as unknown as Target,
    "terminateTree",
    (run: { attemptId: string }, force = false) => {
      sent.push([run.attemptId, force]);
    },
  );
  return { sent, restore: () => stub.mock.restore() };
}

test("close() cancels the active runs of all projects and keeps their output and outcome", async t => {
  if (probeSandbox().driver === "none") return t.skip("no OS sandbox on this host");
  const base = tempDir(t);
  const hostDir = path.join(base, "host");
  const roots = ["A", "B"].map(name => path.join(base, name));
  const server = new HostServer(hostDir);
  const runs = [];
  try {
    await server.listen();
    for (const root of roots) runs.push(await startSleepingRun(server, root, "run-1"));
  } finally {
    await server.close();
  }
  for (const { run } of runs) assert.equal(run.runs, false, "the run ended before close() did");
  const expected = { outcome: "cancelled", reason: HOST_STOPPED, output: "STARTED" };
  for (const root of roots) assert.deepEqual(readAttempt(root, "run-1"), expected);

  // The next host has nothing to recover.
  const next = new HostServer(hostDir);
  try {
    for (const root of roots) assert.equal(next.openProject(root).supervisor.status("run-1").lifecycle, "cancelled");
  } finally {
    await next.close();
  }
  for (const root of roots) assert.deepEqual(readAttempt(root, "run-1"), expected);
});

test("a run that a client is cancelling when the host stops keeps the client's reason", async t => {
  if (probeSandbox().driver === "none") return t.skip("no OS sandbox on this host");
  const base = tempDir(t);
  const root = path.join(base, "proj");
  const server = new HostServer(path.join(base, "host"));
  let cancelled: Promise<unknown> | undefined;
  try {
    const { rt } = await startSleepingRun(server, root, "run-1");
    cancelled = rt.supervisor.cancel("run-1");
    // It asks for the status at the end, which a closed project may refuse.
    cancelled.catch(() => {});
  } finally {
    await server.close();
  }
  await cancelled?.catch(() => {});
  assert.deepEqual(readAttempt(root, "run-1"), {
    outcome: "cancelled",
    reason: "Cancelled by client request",
    output: "STARTED",
  });
});

test("runs that do not end hold close() for one limit, and the next host marks them unknown", async t => {
  if (probeSandbox().driver === "none") return t.skip("no OS sandbox on this host");
  const base = tempDir(t);
  const hostDir = path.join(base, "host");
  const roots = ["A", "B"].map(name => path.join(base, name));
  const server = new HostServer(hostDir);
  let signals: ReturnType<typeof ignoreSignals> | undefined;
  const runs: Awaited<ReturnType<typeof startSleepingRun>>[] = [];
  try {
    await server.listen();
    for (const root of roots) runs.push(await startSleepingRun(server, root, "run-" + path.basename(root)));
    const timers = activeTimers();
    signals = ignoreSignals();
    const started = performance.now();
    const closed = server.close();
    // New work is refused while the host waits.
    await assert.rejects(HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" }));
    const request = { kind: "req", id: "1", method: "host.ping" } as const;
    await assert.rejects(server["dispatch"]({ authenticated: true } as never, request), /The host is stopping/);
    await closed;
    // Two waits of 5 s in a row would take 10 s.
    const elapsed = performance.now() - started;
    assert.ok(elapsed > 4900 && elapsed < 9500, `close() took ${Math.round(elapsed)} ms`);
    assert.ok(activeTimers() <= timers, `${activeTimers() - timers} timers left`);
    assert.deepEqual(signals.sent, [
      ["run-A", false],
      ["run-B", false],
      ["run-A", true],
      ["run-B", true],
    ]);
  } finally {
    await server.close();
    signals?.restore();
  }
  for (const { run } of runs) assert.equal(run.runs, true, "the run is stuck");

  // The lock is free, and the next host ends what is left of the runs.
  const next = new HostServer(hostDir);
  try {
    for (const root of roots) next.openProject(root);
    await until("the old host sees the end of its runs", () => runs.every(({ rt }) => !rt.supervisor.hasActive()));
  } finally {
    await next.close();
  }
  for (const root of roots) {
    const { outcome, reason } = readAttempt(root, "run-" + path.basename(root));
    assert.equal(outcome, "unknown");
    assert.match(reason ?? "", /Service restarted/);
  }
});

/** Starts a log job of 40 s; returns once its worker writes and has reported its own child. */
async function startLogJob(server: HostServer, root: string) {
  const { jobs } = server.openProject(root);
  const job = jobs.start(100_000, 100);
  await until("the job writes", () => job.grandchild && jobs.lines(job.id, 0).total);
  return { job, worker: new WatchedProcess(job.pid), child: new WatchedProcess(job.grandchild) };
}

const readJob = (root: string) =>
  JSON.parse(fs.readFileSync(path.join(root, ".adept", "load", "latest.json"), "utf8")) as LogJob;
type Started = Awaited<ReturnType<typeof startLogJob>>;
type LogJob = Started["job"];

test("close() cancels an active log job and keeps its lines and state", async t => {
  const base = tempDir(t);
  const root = path.join(base, "proj");
  const server = new HostServer(path.join(base, "host"));
  let started: Started;
  try {
    started = await startLogJob(server, root);
  } finally {
    await server.close();
  }
  assert.equal(started.worker.runs, false, "the worker ended before close() did");
  assert.ok(await started.child.ends(), "the child of the worker ends");
  const saved = readJob(root);
  assert.equal(saved.state, "cancelled");
  assert.ok(saved.lines > 0);

  const next = new HostServer(path.join(base, "host"));
  try {
    assert.deepEqual(next.openProject(root).jobs.status(), saved);
  } finally {
    await next.close();
  }
});

test("a log job that does not end holds close() for the limit, and the next host reads it as unknown", async t => {
  const base = tempDir(t);
  const root = path.join(base, "proj");
  const server = new HostServer(path.join(base, "host"));
  type Target = { requestKill: (pid: number) => void };
  let stub: { mock: { restore: () => void } } | undefined;
  let job: Started | undefined;
  try {
    job = await startLogJob(server, root);
    const timers = activeTimers();
    stub = mock.method(LogJobs.prototype as unknown as Target, "requestKill", () => {});
    const started = performance.now();
    await server.close();
    const elapsed = performance.now() - started;
    assert.ok(elapsed > 4900 && elapsed < 9500, `close() took ${Math.round(elapsed)} ms`);
    assert.ok(activeTimers() <= timers, `${activeTimers() - timers} timers left`);
    assert.equal(job.worker.runs, true, "the job is stuck");

    const next = new HostServer(path.join(base, "host"));
    try {
      assert.equal(next.openProject(root).jobs.status()?.state, "unknown");
    } finally {
      await next.close();
    }
  } finally {
    await server.close();
    stub?.mock.restore();
    job?.worker.kill();
    job?.child.kill();
    // The worker's end is saved by the old host; only then can the folder be removed.
    await until("the old host sees the end of its job", () => !/running|cancelling/.test(readJob(root).state));
  }
});
