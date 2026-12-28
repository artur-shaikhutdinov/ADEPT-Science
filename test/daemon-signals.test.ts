// The daemon stops cleanly when it gets a signal and after an error that nobody has caught, and at its start it deletes what
// a crashed one has left.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DAEMON_EXIT } from "../apps/server/src/daemon-exit.ts";
import { ensureHost, HostClient, HostServer } from "../apps/server/src/index.ts";
import { probeSandbox } from "../packages/execution/src/index.ts";
import { WatchedProcess } from "./watched-process.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

type TestContext = { after: (fn: () => unknown) => void; skip: (reason: string) => void };

const DAEMON = fileURLToPath(new URL("../apps/server/src/daemon.ts", import.meta.url));
const NO_SIGNALS =
  process.platform === "win32" && "Windows has no SIGTERM: process.kill() ends the daemon without telling it";

async function until(what: string, done: () => unknown) {
  for (let i = 0; i < 1200; i++) {
    if (await done()) return;
    await pause(25);
  }
  assert.fail("Timed out: " + what);
}

/** Starts the daemon in the foreground, so that the test sees its exit code. `preload` is a module that it loads first. */
function startDaemon(t: TestContext, preload?: string, env: NodeJS.ProcessEnv = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-daemon-signals-"));
  const hostDir = path.join(base, "host");
  const args = preload ? ["--import", pathToFileURL(preload).href] : [];
  const daemon = spawn(process.execPath, [...args, DAEMON, hostDir], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, ...env },
  });
  let stderr = "";
  daemon.stderr.on("data", chunk => (stderr += chunk));
  // Not "exit": the end of its log may come after that.
  const exited = once(daemon, "close").then(([code, signal]) => ({ code, signal }));
  t.after(async () => {
    daemon.kill("SIGKILL");
    await exited;
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  return { base, hostDir, daemon, exited, stderr: () => stderr };
}

async function connect(hostDir: string) {
  let client: HostClient | undefined;
  await until("the daemon answers", async () => {
    try {
      ({ client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" }));
      return true;
    } catch {
      return false;
    }
  });
  return client!;
}

/** Starts a run that prints one line and then sleeps; returns its PID once the host has the line. */
async function startSleepingRun(hostDir: string, root: string): Promise<WatchedProcess> {
  const client = await connect(hostDir);
  const { projectId } = await client.request("host.projects.open", { root });
  fs.writeFileSync(path.join(root, "sleep.py"), "import time\nprint('STARTED', flush=True)\ntime.sleep(30)\n");
  const spec = {
    attemptId: "run-1",
    requestId: "run-1/start",
    entrypointPath: "sleep.py",
    runtime: "python" as const,
    grant: { timeoutMs: 30_000 },
  };
  const { pid } = await client.request("exec.run.start", { spec }, { projectId });
  await until("the script prints", async () =>
    (await client.request("exec.run.logs", { attemptId: "run-1" }, { projectId })).text.includes("STARTED"),
  );
  client.close();
  return new WatchedProcess(pid);
}

/** Opens and closes a host and the project: both must be free. */
async function openNextHost(hostDir: string, root: string) {
  const next = new HostServer(hostDir);
  try {
    next.openProject(root);
  } finally {
    await next.close();
  }
}

for (const signals of [["SIGTERM"], ["SIGINT"], ["SIGHUP"], ["SIGTERM", "SIGHUP"]] as const) {
  test(`${signals.join(" and ")}: the daemon records the end of an active run and exits`, async t => {
    if (NO_SIGNALS) return t.skip(NO_SIGNALS);
    if (probeSandbox().driver === "none") return t.skip("no OS sandbox on this host");
    const { base, hostDir, daemon, exited, stderr } = startDaemon(t);
    const root = path.join(base, "proj");
    const run = await startSleepingRun(hostDir, root);
    for (const signal of signals) daemon.kill(signal);
    assert.deepEqual(await exited, { code: DAEMON_EXIT.stopped, signal: null }, stderr());
    assert.equal(run.runs, false, "the run ended before the daemon did");

    await openNextHost(hostDir, root);
    const project = new Project(root);
    try {
      const { outcome, reason } = project.terminals.get("run-1") ?? {};
      assert.deepEqual({ outcome, reason }, { outcome: "cancelled", reason: "Cancelled because the host stopped" });
      // Only stdout: Python may write a line of its own to stderr in the sandbox.
      const output = (project.chunks.get("run-1") ?? [])
        .filter(c => c.stream === "stdout")
        .map(c => project.bytes(c.digest).toString("utf8"))
        .join("");
      assert.equal(output, "STARTED\n");
    } finally {
      project.close();
    }
  });
}

test("a signal during the start ends the daemon cleanly", async t => {
  if (NO_SIGNALS) return t.skip(NO_SIGNALS);
  const { hostDir, daemon, exited, stderr } = startDaemon(t);
  // The daemon creates this file right before it takes the lock, long before it listens.
  await until("the daemon starts", () => fs.existsSync(path.join(hostDir, "host.lock.sqlite")));
  daemon.kill("SIGTERM");
  assert.deepEqual(await exited, { code: DAEMON_EXIT.stopped, signal: null }, stderr());
  await new HostServer(hostDir).close();
});

/** A module that makes the runs of the daemon survive every signal of their host. */
function stuckRuns(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-stuck-runs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "stuck.mjs");
  const execution = new URL("../packages/execution/src/index.ts", import.meta.url).href;
  fs.writeFileSync(
    file,
    `import { ScriptSupervisor } from ${JSON.stringify(execution)};\nScriptSupervisor.prototype.terminateTree = () => {};\n`,
  );
  return file;
}

test("a stuck run does not keep the daemon alive, and a client gets the next host meanwhile", async t => {
  if (NO_SIGNALS) return t.skip(NO_SIGNALS);
  if (probeSandbox().driver === "none") return t.skip("no OS sandbox on this host");
  const { base, hostDir, daemon, exited, stderr } = startDaemon(t, stuckRuns(t));
  const root = path.join(base, "proj");
  const run = await startSleepingRun(hostDir, root);
  daemon.kill("SIGHUP");
  await until("the daemon stops listening", () => connectFails(hostDir));
  // The first SIGTERM after a SIGHUP does not cut the stop short.
  daemon.kill("SIGTERM");
  const next = ensureHost(hostDir);
  next.catch(() => {});
  const end = await exited;
  await next;
  const client = await connect(hostDir);
  try {
    assert.deepEqual(end, { code: DAEMON_EXIT.stopped, signal: null }, stderr());
    // The next daemon has reopened the project and ended what was left of the run.
    const { projectId } = await client.request("host.projects.open", { root });
    const { lifecycle } = await client.request("exec.run.status", { attemptId: "run-1" }, { projectId });
    assert.equal(lifecycle, "unknown");
    assert.ok(await run.ends(), "the stuck run ends");
  } finally {
    const daemon = new WatchedProcess((await client.request("host.ping")).pid);
    client.close();
    process.kill(daemon.pid, "SIGTERM");
    assert.ok(await daemon.ends(), "the next daemon ends");
  }
});

test("a second SIGTERM ends a daemon that is still stopping", async t => {
  if (NO_SIGNALS) return t.skip(NO_SIGNALS);
  if (probeSandbox().driver === "none") return t.skip("no OS sandbox on this host");
  const { base, hostDir, daemon, exited } = startDaemon(t, stuckRuns(t));
  const root = path.join(base, "proj");
  await startSleepingRun(hostDir, root);
  daemon.kill("SIGTERM");
  await until("the daemon stops listening", () => connectFails(hostDir));
  daemon.kill("SIGTERM");
  assert.deepEqual(await exited, { code: DAEMON_EXIT.failed, signal: null });
  await openNextHost(hostDir, root);
});

async function connectFails(hostDir: string) {
  try {
    (await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" })).client.close();
    return false;
  } catch {
    return true;
  }
}

test("the daemon deletes the old folders of blind reviewers from the temporary folder", async t => {
  // The socket of the daemon is in this folder, and macOS takes no socket path over 103 characters: its own folder is long.
  const parent = process.platform === "win32" ? os.tmpdir() : "/tmp";
  const temp = fs.mkdtempSync(path.join(parent, "adept-daemon-temp-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 }));
  const [old, other] = ["adept-blind-review-abcdef", "adept-blind-review-mine"].map(name => path.join(temp, name));
  for (const dir of [old, other]) fs.mkdirSync(dir);
  // Nobody can make a folder that was created a day ago, so the clock of the daemon is a day ahead.
  const clock = path.join(temp, "clock.mjs");
  fs.writeFileSync(clock, "const { now } = Date;\nDate.now = () => now() + 25 * 60 * 60 * 1000;\n");
  const { hostDir } = startDaemon(t, clock, { TEMP: temp, TMP: temp, TMPDIR: temp });
  (await connect(hostDir)).close();
  await until("the old folder is deleted", () => !fs.existsSync(old));
  assert.ok(fs.existsSync(other));
});

/** A module that runs `then` in the daemon once the test has made the file `trigger` in the folder of the host. */
function onTrigger(t: TestContext, then: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-daemon-error-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "trigger.mjs");
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
import path from "node:path";
const hostDir = process.argv[2];
const timer = setInterval(() => {
  if (!fs.existsSync(path.join(hostDir, "trigger"))) return;
  clearInterval(timer);
  ${then}
}, 20);
timer.unref();
`,
  );
  return file;
}

const FAILURES = [
  ["an error that nobody has caught", "uncaughtException", "throw error;"],
  ["a promise that nobody has caught", "unhandledRejection", "void Promise.reject(error);"],
];
for (const [what, origin, fail] of FAILURES) {
  test(`${what} is in the log without the keys, the daemon stops in order, and a client gets the next one`, async t => {
    const key = "key-of-the-agent-12345";
    const preload = onTrigger(
      t,
      `const token = fs.readFileSync(path.join(hostDir, "session.key"), "utf8").trim();
  const error = new Error("Broken with " + token + " and ${key}");
  // Another one while the host stops: a timer could come after the end of a quick stop.
  setImmediate(() => { throw new Error("The second one"); });
  ${fail}`,
    );
    const { base, hostDir, exited, stderr } = startDaemon(t, preload, { FAILING_AGENT_KEY: key });
    const root = path.join(base, "proj");
    const client = await connect(hostDir);
    const { projectId } = await client.request("host.projects.open", { root });
    const token = fs.readFileSync(path.join(hostDir, "session.key"), "utf8").trim();
    const profile = {
      id: "acp:mock",
      name: "Mock",
      executable: process.execPath,
      arguments: [MOCK_ACP_SCRIPT],
      envRefs: ["FAILING_AGENT_KEY"],
    };
    await client.requestByName("harness.profile.register", { profile });
    const probe = await client.requestByName("harness.profile.probe", { profileId: profile.id, checkVersion: false });
    const { executableDigest, argumentsDigest } = probe.credentialGrant;
    const grant = { envRefs: profile.envRefs, executableDigest, argumentsDigest, grantedAt: new Date().toISOString() };
    await client.requestByName("host.config.update", {
      patch: { profileCredentialGrants: { [profile.id]: grant } },
    });
    const { sessionId } = await client.request(
      "harness.session.start",
      { profileId: profile.id, allowUnverifiedAuth: true },
      { projectId },
    );
    const { turnId } = await client.request(
      "harness.turn.send",
      { sessionId, prompt: "[SLOW] count", awaitCompletion: false },
      { projectId },
    );
    fs.writeFileSync(path.join(hostDir, "trigger"), "");
    assert.deepEqual(await exited, { code: DAEMON_EXIT.failed, signal: null }, stderr());
    client.close();
    const lines = stderr().split(/\r?\n/);
    const failures = lines.filter(line => line.includes(" HOST_FAILED "));
    assert.equal(failures.length, 2, stderr());
    assert.match(
      failures[0],
      new RegExp(`^\\S+Z HOST_FAILED ${origin}: Error: Broken with \\[REDACTED\\] and \\[REDACTED\\]$`),
    );
    assert.match(failures[1], /The second one/);
    assert.match(stderr(), /\n +at .*trigger\.mjs/, "with the stack");
    for (const secret of [token, key]) assert.ok(!stderr().includes(secret));

    // The journal has the end of the turn already: no other host has opened the project yet.
    const project = new Project(root);
    const outcome = project.turns.get(turnId)?.outcome;
    project.close();
    assert.equal(outcome, "failed");

    await ensureHost(hostDir);
    const next = await connect(hostDir);
    const daemon = new WatchedProcess((await next.request("host.ping")).pid);
    await next.request("host.shutdown");
    next.close();
    assert.ok(await daemon.ends(), "the next daemon ends");
  });
}

test("a daemon that cannot stop after an error ends after a while", async t => {
  const host = new URL("../apps/server/src/host.ts", import.meta.url).href;
  // Its clock for the long wait is faster, and nothing closes any more.
  const preload = onTrigger(
    t,
    `const { setTimeout: wait } = globalThis;
  globalThis.setTimeout = (fn, ms, ...args) => wait(fn, ms === 10_000 ? 500 : ms, ...args);
  import(${JSON.stringify(host)}).then(({ HostServer }) => {
    HostServer.prototype.close = () => new Promise(() => {});
    setInterval(() => {}, 1000);
    throw new Error("Broken");
  });`,
  );
  const { hostDir, exited, stderr } = startDaemon(t, preload);
  (await connect(hostDir)).close();
  fs.writeFileSync(path.join(hostDir, "trigger"), "");
  assert.deepEqual(await exited, { code: DAEMON_EXIT.failed, signal: null }, stderr());
  assert.match(stderr(), / HOST_FAILED unhandledRejection: Error: Broken/);
});
