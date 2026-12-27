// Where the socket of the host lies: on Linux in the private folder of the user, else in the temporary folder. A client may
// see another environment than the host, so it takes the address from the folder of the host.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import diagnostics from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ensureHost, HostClient, hostIpcAddress, HostServer } from "../apps/server/src/index.ts";

const DAEMON = fileURLToPath(new URL("../apps/server/src/daemon.ts", import.meta.url));
const onLinux = { skip: process.platform !== "linux" };
const onUnix = { skip: process.platform === "win32" };

function setUp(t: TestContext) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "adept-socket-")));
  const hostDir = path.join(base, "host");
  fs.mkdirSync(hostDir);
  // Its path must be short, also where the temporary folder has a long one.
  const runtimeDir = fs.mkdtempSync(path.join(process.platform === "linux" ? "/tmp" : base, "adept-run-"));
  const hosts: HostServer[] = [];
  const daemons: ChildProcess[] = [];
  const onSpawn = (message: unknown) => {
    daemons.push((message as { process: ChildProcess }).process);
  };
  diagnostics.subscribe("child_process", onSpawn);
  const before = process.env.XDG_RUNTIME_DIR;
  const use = (dir: string | undefined) => {
    if (dir === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = dir;
  };
  t.after(async () => {
    use(before);
    diagnostics.unsubscribe("child_process", onSpawn);
    // First, as one that ensureHost() started in vain would take the folder of a host that closes.
    for (const daemon of daemons) if (daemon.exitCode === null && daemon.signalCode === null) await kill(daemon);
    for (const host of hosts) await host.close();
    for (const dir of [base, runtimeDir])
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  /** Starts a host in this process, with the environment of this moment. */
  const startHost = async () => {
    const host = new HostServer(hostDir);
    hosts.push(host);
    return { host, ...(await host.listen()) };
  };
  /** Starts a host that can be killed. */
  const startDaemon = async () => {
    const daemon = spawn(process.execPath, [DAEMON, hostDir], { stdio: ["ignore", "ignore", "inherit"] });
    for (let i = 0; i < 600 && (await pidAt(hostDir).catch(() => 0)) !== daemon.pid; i++) await pause(50);
    assert.equal(await pidAt(hostDir), daemon.pid);
    return daemon;
  };
  return { base, hostDir, runtimeDir, use, startHost, startDaemon };
}

async function kill(daemon: ChildProcess) {
  daemon.kill("SIGKILL");
  await once(daemon, "exit");
}

async function pidAt(hostDir: string) {
  const { client, hello } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  client.close();
  return hello.pid;
}

test("on Linux the socket lies in the private folder of the user", onLinux, async t => {
  const { hostDir, runtimeDir, use, startHost } = setUp(t);
  use(runtimeDir);
  const { ipcEndpoint } = await startHost();
  assert.equal(path.dirname(ipcEndpoint), runtimeDir);
  assert.equal(fs.statSync(ipcEndpoint).mode & 0o777, 0o600);
  assert.equal(await pidAt(hostDir), process.pid);
});

test("a folder that is not private, or cannot be used, leaves the socket in the temporary folder", onLinux, t => {
  const { base, hostDir, runtimeDir, use } = setUp(t);
  const open = path.join(base, "open");
  fs.mkdirSync(open);
  const link = path.join(base, "link");
  fs.symlinkSync(runtimeDir, link);
  const file = path.join(base, "file");
  fs.writeFileSync(file, "", { mode: 0o700 });
  const long = path.join(base, "x".repeat(80));
  fs.mkdirSync(long, { mode: 0o700 });
  const below = path.join(open, "below");
  fs.mkdirSync(below, { mode: 0o700 });
  // The folder of the administrator is private too, but not ours.
  const foreign = process.getuid!() === 0 ? [] : ["/root"];
  for (const mode of [0o755, 0o701, 0o770, 0o500]) {
    fs.chmodSync(open, mode);
    use(open);
    assert.equal(path.dirname(hostIpcAddress(hostDir)), os.tmpdir(), mode.toString(8));
  }
  fs.chmodSync(open, 0o600);
  const relative = path.relative(process.cwd(), runtimeDir);
  for (const dir of [undefined, "", relative, path.join(base, "none"), below, link, file, long, ...foreign]) {
    use(dir);
    assert.equal(path.dirname(hostIpcAddress(hostDir)), os.tmpdir(), dir);
  }
  fs.chmodSync(open, 0o700);
});

test("only Linux looks at XDG_RUNTIME_DIR", { skip: process.platform === "linux" }, t => {
  const { hostDir, runtimeDir, use } = setUp(t);
  use(undefined);
  const address = hostIpcAddress(hostDir);
  use(runtimeDir);
  assert.equal(hostIpcAddress(hostDir), address);
});

for (const hostKnowsIt of [true, false])
  test(
    `a client finds the host if only the ${hostKnowsIt ? "host" : "client"} knows the private folder`,
    onLinux,
    async t => {
      const { hostDir, runtimeDir, use, startHost } = setUp(t);
      use(hostKnowsIt ? runtimeDir : undefined);
      const { ipcEndpoint } = await startHost();
      use(hostKnowsIt ? undefined : runtimeDir);
      assert.notEqual(hostIpcAddress(hostDir), ipcEndpoint);
      assert.equal(await pidAt(hostDir), process.pid);
      // It starts no second one.
      await ensureHost(hostDir);
      assert.equal(await pidAt(hostDir), process.pid);
      assert.equal(fs.readFileSync(path.join(hostDir, "endpoint"), "utf8"), ipcEndpoint);
    },
  );

test("a host that was killed leaves its socket, and the next one starts at either address", onLinux, async t => {
  const { hostDir, runtimeDir, use, startDaemon } = setUp(t);
  for (const dir of [undefined, runtimeDir, runtimeDir, undefined]) {
    use(dir);
    const daemon = await startDaemon();
    const address = hostIpcAddress(hostDir);
    assert.equal(fs.readFileSync(path.join(hostDir, "endpoint"), "utf8"), address);
    await kill(daemon);
    assert.ok(fs.existsSync(address), "the socket is left");
  }
  // The last one is in the temporary folder.
  use(undefined);
  fs.rmSync(hostIpcAddress(hostDir));
});

for (const inPrivateFolder of [false, true])
  test(
    `a host whose socket was deleted in ${inPrivateFolder ? "the private" : "a temporary"} folder opens it again, and keeps its clients`,
    inPrivateFolder ? onLinux : onUnix,
    async t => {
      const { hostDir, runtimeDir, use, startHost } = setUp(t);
      use(inPrivateFolder ? runtimeDir : undefined);
      const { ipcEndpoint } = await startHost();
      const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
      fs.rmSync(ipcEndpoint);
      await ensureHost(hostDir);
      assert.equal(await pidAt(hostDir), process.pid);
      assert.ok(fs.existsSync(ipcEndpoint), "at its old address");
      assert.equal((await client.request("host.ping")).pid, process.pid);
      client.close();
    },
  );

/** What the timer of the host does every 5 s. */
const look = (host: HostServer) => (host as unknown as { restoreSocket: () => Promise<void> }).restoreSocket();
const hasEnded = (host: HostServer) => (host as unknown as { closed: boolean }).closed;
/** The address that the host would have in the temporary folder. */
function sharedAddress(hostDir: string, use: (dir: string | undefined) => void, runtimeDir: string) {
  use(undefined);
  const address = hostIpcAddress(hostDir);
  use(runtimeDir);
  assert.equal(path.dirname(address), os.tmpdir());
  return address;
}

test("a host whose private folder has gone ends, and the next one can start", onLinux, async t => {
  const { hostDir, runtimeDir, use, startDaemon } = setUp(t);
  const shared = sharedAddress(hostDir, use, runtimeDir);
  const daemon = await startDaemon();
  // A client that is only connected does not hold it.
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  fs.rmSync(runtimeDir, { recursive: true });
  const [code, signal] = await Promise.race([
    once(daemon, "exit"),
    pause(15_000, undefined, { ref: false }).then(() => assert.fail("The host goes on")),
  ]);
  client.close();
  assert.deepEqual([code, signal], [0, null]);
  assert.equal(fs.existsSync(shared), false, "it has not moved to the temporary folder");
  // The user logs in again.
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  assert.notEqual((await startDaemon()).pid, daemon.pid);
});

test("a host without its private folder ends only when its work is done", onLinux, async t => {
  const { base, hostDir, runtimeDir, use, startHost } = setUp(t);
  const shared = sharedAddress(hostDir, use, runtimeDir);
  const { host, ipcEndpoint } = await startHost();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  t.after(() => client.close());
  const { projectId } = await client.request("host.projects.open", { root: path.join(base, "project") });
  const { terminalId } = await client.request("terminal.open", { projectId });
  const projects = [...(host as unknown as { projects: Map<string, { lateWrites: number }> }).projects.values()];

  fs.rmSync(runtimeDir, { recursive: true });
  const goesOn = async (why: string) => {
    await look(host);
    assert.equal(hasEnded(host), false, why);
    assert.equal(fs.existsSync(shared), false, "it has not moved to the temporary folder");
    assert.equal(fs.readFileSync(path.join(hostDir, "endpoint"), "utf8"), ipcEndpoint);
    assert.equal((await client.request("host.ping")).pid, process.pid);
  };
  await goesOn("a terminal runs");

  // The user logs in again before the work has ended.
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  await look(host);
  assert.equal(await pidAt(hostDir), process.pid);
  assert.ok(fs.existsSync(ipcEndpoint));

  fs.rmSync(runtimeDir, { recursive: true });
  // Such a request counts as a run and as a turn do.
  projects[0].lateWrites++;
  await client.request("terminal.input", { projectId, terminalId, data: "exit\n" });
  const running = async () => (await client.request("terminal.list", { projectId })).terminals[0].state === "running";
  for (let i = 0; i < 200 && (await running()); i++) await pause(50);
  assert.equal(await running(), false);
  await goesOn("a request has not ended");
  projects[0].lateWrites--;
  await look(host);
  assert.ok(hasEnded(host), "an ended terminal does not count");
  await host.close();
  await new HostServer(hostDir).close();
});

test("a host does not leave its private folder for the shared one if others can enter it", onLinux, async t => {
  const { hostDir, runtimeDir, use, startHost } = setUp(t);
  const shared = sharedAddress(hostDir, use, runtimeDir);
  // The variable can have a slash at its end.
  use(runtimeDir + "/");
  const { host, ipcEndpoint } = await startHost();
  fs.chmodSync(runtimeDir, 0o755);
  fs.rmSync(ipcEndpoint);
  await look(host);
  assert.equal(hasEnded(host), false);
  for (const address of [shared, ipcEndpoint]) assert.equal(fs.existsSync(address), false, address);
  fs.chmodSync(runtimeDir, 0o700);
  await look(host);
  assert.ok(fs.existsSync(ipcEndpoint));
});
