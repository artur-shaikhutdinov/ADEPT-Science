// A host that cannot start ends: it closes what it opened, frees its folder and tells the client why.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import diagnostics from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DAEMON_EXIT } from "../apps/server/src/daemon-exit.ts";
import { ensureHost, HostClient, hostIpcAddress, HostServer } from "../apps/server/src/index.ts";

const DAEMON = fileURLToPath(new URL("../apps/server/src/daemon.ts", import.meta.url));
const windows = process.platform === "win32";

const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

/** A folder for a host with one project that the host opens at its start. */
async function setUp(t: TestContext) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "adept-start-")));
  const [hostDir, root] = ["host", "proj"].map(name => path.join(base, name));
  const daemons: ChildProcess[] = [];
  const hosts: HostServer[] = [];
  t.after(async () => {
    for (const host of hosts) await host.close();
    for (const daemon of daemons.filter(running)) {
      daemon.kill("SIGKILL");
      await once(daemon, "exit");
    }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  /** A host in this process. */
  const newHost = () => {
    const host = new HostServer(hostDir);
    hosts.push(host);
    return host;
  };
  const useOnce = async () => {
    const host = newHost();
    try {
      host.openProject(root);
    } finally {
      await host.close();
    }
  };
  await useOnce();

  /** Starts the daemon as `ensureHost` does, and waits for its end. */
  const runDaemon = async () => {
    const daemon = spawn(process.execPath, [DAEMON, hostDir], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    daemons.push(daemon);
    const messages: unknown[] = [];
    daemon.on("message", message => messages.push(message));
    let stderr = "";
    daemon.stderr!.on("data", chunk => (stderr += chunk));
    // It starts within a few seconds. Without a limit, one that stays would hold up all tests.
    const limit = setTimeout(() => daemon.kill("SIGKILL"), 30_000);
    const [code, signal] = await once(daemon, "close");
    clearTimeout(limit);
    return { code, signal, messages, stderr };
  };
  return { base, hostDir, daemons, newHost, runDaemon, useOnce };
}

/** Makes the address of the host unusable, but only after its WebSocket server is open. Returns what the system says. */
async function spoilAddress(t: TestContext, hostDir: string): Promise<RegExp> {
  if (windows) {
    // Another program has a pipe of this name.
    const other = net.createServer().listen(hostIpcAddress(hostDir));
    await once(other, "listening");
    t.after(() => other.close());
    return /listen EADDRINUSE/;
  }
  // The host deletes a socket that is there, so the folder is missing. Not in the temporary folder: on macOS that one is so
  // long that the host would refuse the path before it opens anything.
  setTempFolder(t, "/tmp/adept-none");
  return /listen E[A-Z]+/;
}

/** The temporary folder of this process and of the daemons that it starts. On Linux it has the socket only as a second choice. */
function setTempFolder(t: TestContext, dir: string) {
  const before = { TMPDIR: process.env.TMPDIR, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
  process.env.TMPDIR = dir;
  delete process.env.XDG_RUNTIME_DIR;
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

test("a daemon that cannot open its socket says why and ends, and its folder is free", async t => {
  const { hostDir, runDaemon, useOnce } = await setUp(t);
  const why = await spoilAddress(t, hostDir);
  const { code, signal, messages, stderr } = await runDaemon();
  assert.deepEqual({ code, signal }, { code: DAEMON_EXIT.failed, signal: null }, stderr);
  assert.match(stderr, why);
  assert.equal(messages.length, 1);
  assert.match(String(messages[0]), why);
  assert.equal(fs.existsSync(path.join(hostDir, "ws.json")), false, "no client is sent to a host that is gone");
  await useOnce();
});

test("a client gets the reason, and the daemon has ended soon after", async t => {
  const { hostDir, daemons } = await setUp(t);
  const why = await spoilAddress(t, hostDir);
  const logFile = path.join(hostDir, "host.log");
  fs.writeFileSync(logFile, "x".repeat(1024 * 1024 + 1));
  const onSpawn = (message: unknown) => {
    daemons.push((message as { process: ChildProcess }).process);
  };
  diagnostics.subscribe("child_process", onSpawn);
  t.after(() => diagnostics.unsubscribe("child_process", onSpawn));
  await assert.rejects(ensureHost(hostDir), why);
  assert.equal(daemons.length, 1);
  if (running(daemons[0])) await once(daemons[0], "exit", { signal: AbortSignal.timeout(20_000) });
  assert.equal(daemons[0].exitCode, DAEMON_EXIT.failed);
  const log = fs.readFileSync(logFile, "utf8");
  assert.match(log, /^\S+ HOST_START\n/, "a log that is too long was put aside");
  assert.match(log, why, "the reason is in the log of the host too");
  assert.equal(fs.statSync(logFile + ".old").size, 1024 * 1024 + 1);
});

test("a host whose log cannot be opened starts without it", async t => {
  const { hostDir } = await setUp(t);
  fs.mkdirSync(path.join(hostDir, "host.log"));
  await ensureHost(hostDir);
  const { client } = await HostClient.connect({ hostDir });
  await client.request("host.shutdown");
  client.close();
});

test("a host that could not open its socket closes its other port, its project and its lock", async t => {
  const { hostDir, newHost, useOnce } = await setUp(t);
  const why = await spoilAddress(t, hostDir);
  const host = newHost();
  host.restoreProjects();
  await assert.rejects(host.listen(), why);
  // The other port was open: it answers, whatever it says.
  await fetch(host.httpUrl);
  await host.close();
  await assert.rejects(fetch(host.httpUrl));
  await useOnce();
});

test("a temporary folder with a long path is named as the reason", { skip: windows }, async t => {
  const { base, hostDir, newHost, runDaemon } = await setUp(t);
  const limit = process.platform === "linux" ? 107 : 103;
  const socket = "/" + path.basename(hostIpcAddress(hostDir));
  // Letters of two bytes: the limit counts bytes.
  const temp = path.join(base, "é".repeat(60));
  fs.mkdirSync(temp);
  setTempFolder(t, temp);
  const { code, messages } = await runDaemon();
  assert.equal(code, DAEMON_EXIT.failed);
  const size = Buffer.byteLength(temp + socket);
  assert.match(String(messages[0]), new RegExp(`too long .* has ${size} bytes.*allows ${limit}\\. Set TMPDIR`));

  // The longest path that this system takes is not refused, and one more byte is.
  const parent = fs.realpathSync.native(fs.mkdtempSync("/tmp/adept-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const longest = path.join(parent, "x".repeat(limit - socket.length - parent.length - 1));
  for (const dir of [longest, longest + "x"]) {
    fs.mkdirSync(dir);
    process.env.TMPDIR = dir;
    const host = newHost();
    try {
      if (dir === longest) await host.listen();
      else await assert.rejects(host.listen(), /too long/);
    } finally {
      await host.close();
    }
  }
});

test("a daemon that finds a running host leaves it and its files alone", async t => {
  const { hostDir, newHost, runDaemon } = await setUp(t);
  await newHost().listen();
  const files = () =>
    ["session.key", "endpoint", "ws.json", "projects.json"].map(name => {
      const file = path.join(hostDir, name);
      return [name, fs.readFileSync(file, "utf8"), fs.statSync(file).mtimeMs];
    });
  const before = files();
  const { code, messages } = await runDaemon();
  // No message: the client waits for the other host and does not give up.
  assert.deepEqual({ code, messages }, { code: DAEMON_EXIT.locked, messages: [] });
  assert.deepEqual(files(), before);
  for (const transport of ["ipc", "ws"] as const) {
    const { client } = await HostClient.connect({ hostDir, transport, clientKind: "test" });
    assert.equal((await client.request("host.ping")).pid, process.pid);
    client.close();
  }
});
