// What the window does if another program, or another host, answers at the address of its host after a lost connection.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createLoopbackWsServer, HostServer, readHostConnectionInfo } from "../apps/server/src/index.ts";
import type { RpcEvtFrame, RpcReqFrame } from "../packages/contracts/src/index.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

const g = globalThis as any;
g.window ??= globalThis;
const { WsTransportClient } = await import("../apps/web/src/transport/client.ts");
const { resolveBootstrap } = await import("../apps/web/src/bootstrap.ts");

/** The pause before the client connects again is 250 ms. */
const SEVERAL_TRIES = 1200;

/** A program that takes each token and answers with `hostId`, which a test can change. */
async function standIn(t: TestContext, hostId: string | undefined) {
  const program = { hostId, seen: [] as string[], connections: 0, url: "", drop: () => {} };
  const { server, url } = await createLoopbackWsServer(peer => {
    program.connections++;
    program.drop = () => peer.close(1000);
    peer.onMessage(raw => {
      const req = JSON.parse(raw) as RpcReqFrame;
      program.seen.push(req.method);
      const send = (frame: object) => peer.sendText(JSON.stringify(frame));
      // An event that nobody has asked for, before the answer and after it.
      const event = { kind: "evt", streamId: "inbox", sequence: 1, payload: { from: program.hostId } };
      send(event);
      send({ kind: "res", id: req.id, ok: true, result: { protocolVersion: 1, hostId: program.hostId } });
      send(event);
    });
  });
  program.url = url;
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return program;
}

function connectWindow(t: TestContext, boot: { wsUrl: string; token: string; hostId?: string }) {
  const client = new WsTransportClient({ ...boot, clientKind: "desktop" });
  t.after(() => client.close());
  const states: string[] = [];
  const events: RpcEvtFrame[] = [];
  let reconnects = 0;
  client.onStatus(state => states.push(state));
  client.onEvent(event => events.push(event));
  // As the window does: it loads everything again.
  client.onReconnect(() => {
    reconnects++;
    client.request("host.projects.list").catch(() => {});
  });
  return { client, states, events, reconnects: () => reconnects };
}

async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 300 && !done(); i++) await pause(20);
  assert.ok(done(), what);
}

test("another program at the address of the host gets only the hello, and the window stops", async t => {
  const program = await standIn(t, "mine");
  const { client, states, events, reconnects } = connectWindow(t, {
    wsUrl: program.url,
    token: "t",
    hostId: "mine",
  });
  await client.connect();
  await client.request("host.projects.list");
  assert.deepEqual(program.seen, ["host.hello", "host.projects.list"]);

  // The same host again: the window goes on.
  program.drop();
  await until(() => reconnects() === 1 && program.seen.length === 4, "connected again");
  assert.equal(client.getState(), "connected");

  for (const other of ["other", undefined]) {
    const window = connectWindow(t, { wsUrl: program.url, token: "t", hostId: "mine" });
    program.hostId = "mine";
    await window.client.connect();
    program.hostId = other;
    program.seen.length = 0;
    // The last event of the own host may come after `connect()`, but not after the end of its connection.
    let ended = false;
    window.client.onStatus(state => {
      if (state !== "reconnecting" || ended) return;
      ended = true;
      window.events.length = 0;
    });
    const before = program.connections;
    program.drop();
    await until(() => window.client.getState() === "foreignHost", "the window sees another host");
    await pause(SEVERAL_TRIES);
    assert.deepEqual(program.seen, ["host.hello"]);
    assert.equal(program.connections, before + 1, "it does not try again");
    assert.deepEqual(window.events, [], "no event of another program counts");
    assert.equal(window.reconnects(), 0);
    assert.equal(window.client.isAuthenticated(), false);
    assert.deepEqual(window.states, ["connecting", "connected", "reconnecting", "reconnecting", "foreignHost"]);
    await assert.rejects(window.client.request("host.projects.list"), /not connected/);
    await assert.rejects(window.client.connect(), /stopped/);
    assert.deepEqual(program.seen, ["host.hello"]);
  }
  assert.ok(events.length > 0, "the events of the own host count");
});

test("the window does not believe another program at its first connection either", async t => {
  const program = await standIn(t, "other");
  const { client, states } = connectWindow(t, { wsUrl: program.url, token: "t", hostId: "mine" });
  await assert.rejects(client.connect(), (error: any) => {
    assert.equal(error.failure.code, "UNAUTHORIZED");
    assert.match(error.message, /Another program answers/);
    return true;
  });
  await pause(SEVERAL_TRIES);
  assert.deepEqual(program.seen, ["host.hello"]);
  assert.deepEqual(states, ["connecting", "foreignHost"]);
});

test("a window that does not know the ID of its host works as before", async t => {
  const program = await standIn(t, "one");
  const { client, reconnects } = connectWindow(t, { wsUrl: program.url, token: "t" });
  await client.connect();
  program.hostId = "two";
  program.drop();
  await until(() => reconnects() === 1, "connected again");
  assert.equal(client.getState(), "connected");
  await client.request("host.projects.list");
});

test("a host that was started again: the old window waits, and one with the new bootstrap connects", async t => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "adept-foreign-")));
  const hostDir = path.join(base, "host");
  const hosts: HostServer[] = [];
  t.after(async () => {
    for (const host of hosts) await host.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const start = async () => {
    const host = new HostServer(hostDir);
    hosts.push(host);
    await host.listen();
    // What the desktop app gives the window.
    const { wsUrl, token, hostId } = readHostConnectionInfo(hostDir);
    assert.equal(hostId, host.hostId);
    return { host, wsUrl, token, hostId };
  };
  const first = await start();
  const old = connectWindow(t, first);
  assert.equal((await old.client.connect()).hostId, first.hostId);

  await first.host.close();
  const second = await start();
  assert.notEqual(second.hostId, first.hostId);
  assert.notEqual(second.token, first.token);
  await pause(SEVERAL_TRIES);
  assert.equal(old.client.getState(), "reconnecting", "nobody answers at the old address");

  const fresh = connectWindow(t, second);
  assert.equal((await fresh.client.connect()).hostId, second.hostId);
  assert.deepEqual(await fresh.client.request("host.ping").then(pong => pong.hostId), second.hostId);

  // Should a new host get the old port, it refuses the old token itself: the window does not call it another program.
  const mixed = connectWindow(t, { ...first, wsUrl: second.wsUrl });
  await assert.rejects(mixed.client.connect(), /Invalid host session token/);
  assert.notEqual(mixed.client.getState(), "foreignHost");
});

test("adept web gives the browser the ID of the host, and a reload keeps it", async t => {
  const hostDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "adept-web-")));
  const host = new HostServer(hostDir);
  t.after(async () => {
    await host.close();
    fs.rmSync(hostDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  await host.listen();
  const child = spawn(process.execPath, [CLI, "web"], { env: { ...process.env, ADEPT_HOST_DIR: hostDir } });
  let out = "";
  child.stdout.on("data", chunk => (out += chunk));
  await once(child, "close");
  const url = new URL(JSON.parse(out).url);

  const stored = new Map<string, string>();
  const page = {
    location: { hash: url.hash, pathname: "/", search: "" },
    history: { replaceState: () => (page.location.hash = "") },
    sessionStorage: {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => stored.set(k, v),
    },
  };
  const before = g.window;
  g.window = page;
  try {
    const boot = await resolveBootstrap();
    assert.deepEqual([boot.hostId, boot.token, boot.wsUrl], [host.hostId, host.token, host.wsUrl]);
    assert.equal(page.location.hash, "");
    assert.deepEqual(await resolveBootstrap(), JSON.parse(JSON.stringify(boot)));
    // An address without the ID, as an older `adept web` gave it.
    page.location.hash = "#ws=ws%3A%2F%2F127.0.0.1%3A1%2Frpc&token=t";
    assert.equal((await resolveBootstrap()).hostId, undefined);
  } finally {
    g.window = before;
  }
});
