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
    return await host.listen();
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

test("a host whose socket was deleted opens it again, and keeps its clients", onUnix, async t => {
  const { hostDir, use, startHost } = setUp(t);
  use(undefined);
  const { ipcEndpoint } = await startHost();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  fs.rmSync(ipcEndpoint);
  await ensureHost(hostDir);
  assert.equal(await pidAt(hostDir), process.pid);
  assert.equal((await client.request("host.ping")).pid, process.pid);
  client.close();
});

test("a host whose private folder has gone moves its socket", onLinux, async t => {
  const { hostDir, runtimeDir, use, startHost } = setUp(t);
  use(runtimeDir);
  await startHost();
  fs.rmSync(runtimeDir, { recursive: true });
  await ensureHost(hostDir);
  assert.equal(await pidAt(hostDir), process.pid);
  assert.equal(path.dirname(fs.readFileSync(path.join(hostDir, "endpoint"), "utf8")), os.tmpdir());
});
