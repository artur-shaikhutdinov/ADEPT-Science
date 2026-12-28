// A window gets the next host by itself only after its host has ended because of an error that nobody has caught.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HOST_STABLE_MS, HOST_STARTS, HostConnection } from "../apps/desktop/src/host-connection.ts";
import {
  createLoopbackWsServer,
  ensureHost,
  HostClient,
  HostServer,
  readHostConnectionInfo,
} from "../apps/server/src/index.ts";
import { WS_HOST_FAILED, type RpcReqFrame } from "../packages/contracts/src/index.ts";
import { isProcessAlive } from "../packages/execution/src/index.ts";
import { WatchedProcess } from "./watched-process.ts";

const g = globalThis as any;
g.window ??= globalThis;
const { WsTransportClient } = await import("../apps/web/src/transport/client.ts");
const { ThreadSessionRegistry } = await import("../apps/web/src/lib/sessionRegistry.ts");

const DAEMON = fileURLToPath(new URL("../apps/server/src/daemon.ts", import.meta.url));
/** The pause before the client connects again is 250 ms. */
const SEVERAL_TRIES = 1200;

async function until(what: string, done: () => unknown) {
  for (let i = 0; i < 1600; i++) {
    if (await done()) return;
    await pause(25);
  }
  assert.fail("Timed out: " + what);
}

type Address = { wsUrl: string; token: string; hostId?: string };

/** A window whose hosts come from `open`, as in the desktop app. */
function connectWindow(t: TestContext, address: Address, connection: HostConnection<Address>) {
  const asked: boolean[] = [];
  const states: string[] = [];
  let reason: string | undefined;
  const client = new WsTransportClient({
    ...address,
    clientKind: "desktop",
    nextHost: async (failedHostId, byUser) => {
      asked.push(byUser);
      await connection.next(failedHostId, byUser);
      return await connection.current();
    },
  });
  t.after(() => client.close());
  client.onStatus((state, why) => {
    reason = why;
    if (states.at(-1) !== state) states.push(state);
  });
  return { client, asked, states, reason: () => reason };
}

/** A host in a process of its own that runs `then` once `fail()` is called. */
async function breakableHost(t: TestContext, then = `throw new Error("Broken with " + token);`) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "adept-host-restart-")));
  const hostDir = path.join(base, "host");
  const preload = path.join(base, "trigger.mjs");
  fs.writeFileSync(
    preload,
    `import fs from "node:fs";
import path from "node:path";
const hostDir = process.argv[2];
const timer = setInterval(() => {
  if (!fs.existsSync(path.join(hostDir, "trigger"))) return;
  clearInterval(timer);
  const token = fs.readFileSync(path.join(hostDir, "session.key"), "utf8").trim();
  ${then}
}, 20);
timer.unref();
`,
  );
  const daemon = spawn(process.execPath, ["--import", pathToFileURL(preload).href, DAEMON, hostDir], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  daemon.stderr.on("data", chunk => (log += chunk));
  const exited = once(daemon, "close").then(([code]) => code as number | null);
  t.after(async () => {
    daemon.kill("SIGKILL");
    await exited;
    await stopHost(hostDir);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  await until("the host answers", () => hostAnswers(hostDir));
  const open = async (last?: Address): Promise<Address> => {
    const port = last && Number(new URL(last.wsUrl).port);
    const { wsUrl, token, hostId } = readHostConnectionInfo(await ensureHost(hostDir, undefined, undefined, port));
    return { wsUrl, token, hostId };
  };
  const connection = new HostConnection(open);
  return {
    base,
    hostDir,
    daemon,
    exited,
    connection,
    address: await connection.current(),
    log: () => log,
    fail: () => fs.writeFileSync(path.join(hostDir, "trigger"), ""),
  };
}

async function hostAnswers(hostDir: string) {
  try {
    (await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" })).client.close();
    return true;
  } catch {
    return false;
  }
}

async function stopHost(hostDir: string) {
  try {
    const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
    const host = new WatchedProcess((await client.request("host.ping")).pid);
    await client.request("host.shutdown");
    client.close();
    assert.ok(await host.ends(), "the next host ends");
  } catch {
    // None runs any more.
  }
}

test("after an error the window goes on with the next host, at the same port and with the new token", async t => {
  const host = await breakableHost(t);
  const { client, asked, states } = connectWindow(t, host.address, host.connection);
  let reconnects = 0;
  client.onReconnect(() => reconnects++);
  await client.connect();
  host.fail();
  await until("connected to the next host", () => reconnects === 1);
  assert.equal(await host.exited, 1);
  assert.deepEqual(asked, [false]);
  assert.deepEqual(states, ["connecting", "connected", "hostStarting", "reconnecting", "connected"]);

  const next = await host.connection.current();
  assert.equal(next.wsUrl, host.address.wsUrl, "the page may connect only to this port");
  assert.notEqual(next.token, host.address.token);
  assert.notEqual(next.hostId, host.address.hostId);
  assert.equal((await client.request("host.ping")).hostId, next.hostId);

  const logs = host.log() + fs.readFileSync(path.join(host.hostDir, "host.log"), "utf8");
  assert.match(logs, /HOST_FAILED/);
  for (const { token } of [host.address, next]) assert.ok(!logs.includes(token));
});

test("the next host waits for one that hangs while it stops, until its timer ends it", async t => {
  const supervisor = new URL("../packages/execution/src/index.ts", import.meta.url).href;
  // Its clock for the long wait is faster, and a run of the open project never ends.
  const host = await breakableHost(
    t,
    `const { setTimeout: wait } = globalThis;
  globalThis.setTimeout = (fn, ms, ...args) => wait(fn, ms === 10_000 ? 3000 : ms, ...args);
  import(${JSON.stringify(supervisor)}).then(({ ScriptSupervisor }) => {
    ScriptSupervisor.prototype.cancelAllForHostStop = () => new Promise(() => {});
    setInterval(() => {}, 1000);
    throw new Error("Broken");
  });`,
  );
  const { client, asked, states } = connectWindow(t, host.address, host.connection);
  await client.connect();
  const { projectId } = await client.request("host.projects.open", { root: path.join(host.base, "proj") });
  const started = performance.now();
  host.fail();
  await until("the window hears of it at once", () => states.includes("hostStarting"));
  assert.ok(performance.now() - started < 2500, "not only at the end of the old host");
  assert.equal(isProcessAlive(host.daemon.pid!), true);
  await until("connected to the next host", () => states.filter(s => s === "connected").length === 2);
  assert.equal(await host.exited, 1);
  assert.ok(performance.now() - started > 2900);
  assert.deepEqual(asked, [false]);
  const { projects } = await client.request("host.projects.list");
  assert.ok(projects.some(p => p.projectId === projectId));
});

test("a host that was stopped on purpose, or that was killed, is not started again", async t => {
  const stops = {
    shutdown: async (host: Awaited<ReturnType<typeof breakableHost>>) => {
      const { client } = await HostClient.connect({ hostDir: host.hostDir, transport: "ipc", clientKind: "test" });
      await client.request("host.shutdown");
      client.close();
    },
    kill: async (host: Awaited<ReturnType<typeof breakableHost>>) => void host.daemon.kill("SIGKILL"),
  };
  for (const stop of Object.values(stops)) {
    const host = await breakableHost(t);
    const { client, asked } = connectWindow(t, host.address, host.connection);
    await client.connect();
    await stop(host);
    await host.exited;
    await until("the window has noticed", () => client.getState() === "reconnecting");
    await pause(SEVERAL_TRIES);
    assert.deepEqual(asked, []);
    assert.equal(client.getState(), "reconnecting");
    assert.equal(await hostAnswers(host.hostDir), false);
    await client.startHost();
    assert.deepEqual(asked, [], "also a click counts only when the window has given up");
  }
});

test("a window that cannot start a host connects again as before", async t => {
  const host = await breakableHost(t);
  const client = new WsTransportClient({ ...host.address, clientKind: "web" });
  t.after(() => client.close());
  await client.connect();
  host.fail();
  await host.exited;
  await pause(SEVERAL_TRIES);
  assert.equal(client.getState(), "reconnecting");
  assert.equal(await hostAnswers(host.hostDir), false);
});

/** Hosts that fail right after the hello, or before it. */
async function failingHosts(t: TestContext, when: { hello: boolean }) {
  let opened = 0;
  let healthy = false;
  const { server, url } = await createLoopbackWsServer(peer => {
    peer.onMessage(raw => {
      const req = JSON.parse(raw) as RpcReqFrame;
      if (!when.hello && !healthy && opened > 1) return peer.close(1001);
      peer.sendText(JSON.stringify({ kind: "res", id: req.id, ok: true, result: { hostId: `host-${opened}` } }));
      if (!healthy) setTimeout(() => peer.close(WS_HOST_FAILED), 20);
    });
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const open = async () => ({ wsUrl: url, token: "t", hostId: `host-${++opened}` });
  return { open, opened: () => opened, heal: () => (healthy = true) };
}

for (const hello of [true, false]) {
  test(`hosts that fail again ${hello ? "right after" : "before"} the hello: the window stops, and a click tries once more`, async t => {
    const hosts = await failingHosts(t, { hello });
    const connection = new HostConnection<Address>(hosts.open);
    const window = connectWindow(t, await connection.current(), connection);
    await window.client.connect();
    await until("the window gives up", () => window.client.getState() === "hostFailed");
    assert.equal(hosts.opened(), 1 + HOST_STARTS);
    assert.match(window.reason() ?? "", /failed again/);
    await pause(SEVERAL_TRIES);
    assert.equal(hosts.opened(), 1 + HOST_STARTS, "it does not go on by itself");

    await window.client.startHost();
    await until("the window gives up again", () => window.client.getState() === "hostFailed");
    assert.equal(hosts.opened(), 2 + HOST_STARTS);

    hosts.heal();
    await window.client.startHost();
    assert.equal(window.client.getState(), "connected");
    await pause(100);
    assert.equal(window.client.getState(), "connected");
  });
}

test("the main process counts the starts of the hosts", async () => {
  let clock = 0;
  let opened = 0;
  let broken = false;
  const connection = new HostConnection<{ hostId: string; after?: string }>(
    async last => {
      if (broken) throw new Error("The host did not start");
      return { hostId: String(++opened), after: last?.hostId };
    },
    () => clock,
  );
  assert.deepEqual(await connection.current(), { hostId: "1", after: undefined });
  assert.equal(connection.current(), connection.current());

  // Two questions at once start one host, and a late one about an earlier host starts none.
  await Promise.all([connection.next("1", false), connection.next("1", false)]);
  await connection.next("1", false);
  assert.deepEqual(await connection.current(), { hostId: "2", after: "1" });

  await connection.next("2", false);
  await connection.next("3", false);
  await assert.rejects(connection.next("4", false), /failed again/);
  // One that has run for a while starts a new count.
  clock += HOST_STABLE_MS;
  await connection.next("4", false);
  assert.equal((await connection.current()).hostId, "5");

  broken = true;
  await assert.rejects(connection.next("5", false), /did not start/);
  assert.equal((await connection.current()).hostId, "5", "the next question is still about the last host");
  broken = false;
  await connection.next("5", true);
  assert.equal((await connection.current()).hostId, "6");
});

test("a host takes another port if the one it should have is taken", async t => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "adept-host-port-")));
  const hosts: HostServer[] = [];
  t.after(async () => {
    for (const host of hosts) await host.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const start = async (name: string, wsPort?: number) => {
    const host = new HostServer(path.join(base, name), {}, { wsPort });
    hosts.push(host);
    return (await host.listen()).wsPort;
  };
  const port = await start("one");
  const other = await start("two", port);
  assert.ok(other > 0 && other !== port);
  await hosts[0].close();
  assert.equal(await start("three", port), port);
});

test("the window forgets the sessions of a host that has ended, and keeps the turn that ran", () => {
  const registry = new ThreadSessionRegistry();
  registry.setSession("p::t::a::default::supervised", "s");
  registry.unaware.add("s");
  const turn = {
    projectId: "p",
    threadId: "t",
    cardId: "c",
    sessionId: "s",
    startedAt: 0,
    profileId: "a",
    turnId: "u",
  };
  registry.setActiveTurn({ ...turn, live: { textStart: 0, text: "so far" }, awaited: false });
  registry.hostEnded();
  assert.equal(registry.hasSessions("p", "t"), false);
  assert.equal(registry.unaware.size, 0);
  assert.equal(registry.getActiveTurn("p", "t")?.live.text, "so far");
});
