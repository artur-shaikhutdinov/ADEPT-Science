// The daemon stops cleanly when it gets a signal, and at its start it deletes what a crashed one has left.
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
import { isProcessAlive, probeSandbox } from "../packages/execution/src/index.ts";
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
  const exited = once(daemon, "exit").then(([code, signal]) => ({ code, signal }));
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
async function startSleepingRun(hostDir: string, root: string): Promise<number> {
  const client = await connect(hostDir);
  const { projectId } = await client.request<{ projectId: string }>("host.projects.open", { root });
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
  return pid;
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
    const pid = await startSleepingRun(hostDir, root);
    for (const signal of signals) daemon.kill(signal);
    assert.deepEqual(await exited, { code: DAEMON_EXIT.stopped, signal: null }, stderr());
    assert.equal(isProcessAlive(pid), false, "the run ended before the daemon did");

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
  const pid = await startSleepingRun(hostDir, root);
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
    const { projectId } = await client.request<{ projectId: string }>("host.projects.open", { root });
    const { lifecycle } = await client.request("exec.run.status", { attemptId: "run-1" }, { projectId });
    assert.equal(lifecycle, "unknown");
    await until("the stuck run ends", () => !isProcessAlive(pid));
  } finally {
    const { pid: nextPid } = await client.request<{ pid: number }>("host.ping");
    client.close();
    process.kill(nextPid, "SIGTERM");
    await until("the next daemon ends", () => !isProcessAlive(nextPid));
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
