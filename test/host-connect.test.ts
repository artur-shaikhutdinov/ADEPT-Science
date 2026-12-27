// How a client reaches the host: whom it believes, how long it waits, and that nothing stays open when it gives up.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import diagnostics from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  createLoopbackWsServer,
  ensureHost,
  HostClient,
  hostIpcAddress,
  HostServer,
  readHostConnectionInfo,
} from "../apps/server/src/index.ts";
import { ServiceError, type RpcReqFrame } from "../packages/contracts/src/index.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const windows = process.platform === "win32";
const KEY = "key of the host";
const HOST_ID = "id of the host";

const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

function setUp(t: TestContext) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "adept-connect-")));
  const hostDir = path.join(base, "host");
  fs.mkdirSync(hostDir);
  const daemons: ChildProcess[] = [];
  const hosts: HostServer[] = [];
  const onSpawn = (message: unknown) => {
    daemons.push((message as { process: ChildProcess }).process);
  };
  diagnostics.subscribe("child_process", onSpawn);
  t.after(async () => {
    diagnostics.unsubscribe("child_process", onSpawn);
    // First, as one that is still starting would take the folder of a host that closes.
    for (const daemon of daemons.filter(running)) {
      daemon.kill();
      await once(daemon, "exit");
    }
    for (const host of hosts) await host.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const write = (name: string, content: string) => fs.writeFileSync(path.join(hostDir, name), content);
  /** A host in this process. */
  const newHost = () => {
    const host = new HostServer(hostDir);
    hosts.push(host);
    return host;
  };
  return { hostDir, daemons, write, newHost };
}

type Answer = (req: RpcReqFrame) => object | undefined | Promise<object | undefined>;
const welcome = (hostId = HOST_ID) => ({ ok: true, result: { hostId, pid: 1, projects: [] } });
const refusal = (code: string) => ({ ok: false, failure: { code, message: "No" } });

/**
 * A program at both addresses of the host, with the files that a real one leaves. `answer` gives what it says to a
 * request, or undefined if it says nothing. `open` counts the connections that have not ended.
 */
async function standIn(t: TestContext, { hostDir, write }: ReturnType<typeof setUp>, answer: Answer) {
  const seen: RpcReqFrame[] = [];
  let open = 0;
  const reply = async (raw: string, send: (text: string) => void) => {
    const req = JSON.parse(raw) as RpcReqFrame;
    seen.push(req);
    const res = await answer(req);
    if (res) send(JSON.stringify({ kind: "res", id: req.id, ...res }) + "\n");
  };
  const sockets = new Set<net.Socket>();
  const ipc = net.createServer(sock => {
    open++;
    sockets.add(sock);
    sock.setEncoding("utf8");
    sock.on("data", (line: string) => void reply(line, text => sock.write(text)));
    sock.on("error", () => {});
    sock.on("close", () => open--);
  });
  ipc.listen(hostIpcAddress(hostDir));
  await once(ipc, "listening");
  const ws = await createLoopbackWsServer(peer => {
    open++;
    peer.onMessage(raw => void reply(raw, text => peer.sendText(text)));
    peer.onClose(() => open--);
  });
  t.after(() => {
    for (const sock of sockets) sock.destroy();
    ipc.close();
    ws.server.closeAllConnections();
    ws.server.close();
  });
  write("session.key", KEY);
  write("endpoint", hostIpcAddress(hostDir));
  write("ws.json", JSON.stringify({ url: ws.url, port: ws.port, pid: 1, hostId: HOST_ID }));
  const allClosed = async () => {
    for (let i = 0; i < 200 && open > 0; i++) await pause(20);
    assert.equal(open, 0, "a connection stays open");
  };
  return { seen, allClosed };
}

const failsWith =
  (code: string, message = /./) =>
  (error: unknown) => {
    assert.ok(error instanceof ServiceError, String(error));
    assert.equal(error.failure.code, code);
    assert.match(error.message, message);
    return true;
  };
const within = <T>(ms: number, work: Promise<T>) =>
  Promise.race([work, pause(ms, undefined, { ref: false }).then(() => assert.fail(`Not done after ${ms} ms`))]);

for (const transport of ["ipc", "ws"] as const) {
  for (const code of ["UNAUTHORIZED", "PROTOCOL_UNSUPPORTED"])
    test(`${transport}: the connection ends when the host refuses the client (${code})`, async t => {
      const host = setUp(t);
      const { allClosed } = await standIn(t, host, () => refusal(code));
      await assert.rejects(HostClient.connect({ hostDir: host.hostDir, transport }), failsWith(code));
      await allClosed();
    });

  test(`${transport}: a program that says nothing is waited for only so long`, async t => {
    const host = setUp(t);
    const { allClosed } = await standIn(t, host, () => undefined);
    const connecting = HostClient.connect({ hostDir: host.hostDir, transport, answerLimitMs: 300 });
    await assert.rejects(within(5000, connecting), /did not answer within 0.3 s/);
    await allClosed();
  });

  test(`${transport}: a host that answers late is no dead one`, async t => {
    const host = setUp(t);
    await standIn(t, host, async () => {
      await pause(1500);
      return welcome();
    });
    const { client, hello } = await HostClient.connect({ hostDir: host.hostDir, transport });
    client.close();
    assert.equal(hello.hostId, HOST_ID);
  });

  test(`${transport}: a program that only says it is the host gets no request`, async t => {
    const host = setUp(t);
    const { seen, allClosed } = await standIn(t, host, () => welcome("another"));
    await assert.rejects(
      HostClient.connect({ hostDir: host.hostDir, transport }),
      failsWith("UNAUTHORIZED", /Another program answers/),
    );
    await allClosed();
    assert.deepEqual([...new Set(seen.map(req => req.method))], ["host.hello"]);
  });

  test(`${transport}: a client that read the files of the host before gets to the new one`, async t => {
    const host = setUp(t);
    // The new host already listens, and its files come a moment later.
    const { seen } = await standIn(t, host, req =>
      req.params?.token === "new key" ? welcome("new id") : refusal("UNAUTHORIZED"),
    );
    const { url } = JSON.parse(fs.readFileSync(path.join(host.hostDir, "ws.json"), "utf8"));
    const connecting = HostClient.connect({ hostDir: host.hostDir, transport });
    while (!seen.length) await pause(5);
    host.write("ws.json", JSON.stringify({ url, hostId: "new id" }));
    host.write("session.key", "new key");
    const { client, hello } = await connecting;
    client.close();
    assert.equal(hello.hostId, "new id");
  });
}

test("a WebSocket server that does not even open the connection is waited for only so long", async t => {
  const { hostDir, write } = setUp(t);
  const sockets: net.Socket[] = [];
  const server = net.createServer(sock => sockets.push(sock.on("error", () => {}))).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const sock of sockets) sock.destroy();
    server.close();
  });
  write("session.key", KEY);
  write("ws.json", JSON.stringify({ url: `ws://127.0.0.1:${(server.address() as net.AddressInfo).port}/` }));
  const connecting = HostClient.connect({ hostDir, transport: "ws", answerLimitMs: 300 });
  await assert.rejects(within(5000, connecting), /did not answer within 0.3 s/);
});

test("the command line ends after the host has refused it", async t => {
  const { hostDir, newHost } = setUp(t);
  await newHost().listen();
  const cli = spawn(process.execPath, [CLI, "shutdown"], {
    env: { ...process.env, ADEPT_HOST_DIR: hostDir, ADEPT_HOST_TOKEN: "wrong" },
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  let said = "";
  cli.stderr.on("data", chunk => (said += chunk));
  const [code] = await once(cli, "close", { signal: AbortSignal.timeout(20_000) });
  assert.equal(code, 1);
  assert.equal(JSON.parse(said).code, "UNAUTHORIZED");
});

test("the key of the host comes last, so whoever has it finds the rest of the files", async t => {
  const { hostDir, newHost } = setUp(t);
  const written: string[] = [];
  const watcher = fs.watch(hostDir, (_event, name) => name && written.push(name));
  t.after(() => watcher.close());
  await newHost().listen();
  for (let i = 0; i < 100 && !written.includes("session.key"); i++) await pause(20);
  const [key, ...rest] = ["session.key", "endpoint", "ws.json"].map(name => written.indexOf(name));
  for (const other of rest) assert.ok(other >= 0 && other < key, written.join(" "));
});

for (const [what, answer] of [
  ["says nothing", () => undefined],
  ["says that it is the host", () => welcome("another")],
] as const)
  test(`ensureHost does not stay with a program at the address that ${what}`, async t => {
    const host = setUp(t);
    const { seen } = await standIn(t, host, answer);
    const ensured = within(30_000, ensureHost(host.hostDir, 500));
    if (windows) {
      // Nobody can take the name of a pipe away.
      await assert.rejects(ensured, /EADDRINUSE/);
    } else {
      // The new host puts its own socket in place of the one of this user.
      await ensured;
      assert.equal(readHostConnectionInfo(host.hostDir).pid, host.daemons[0].pid);
    }
    assert.equal(host.daemons.length, 1);
    assert.deepEqual([...new Set(seen.map(req => req.method))], ["host.hello"]);
  });

test("ensureHost names a host that holds the folder but does not answer", async t => {
  const { hostDir, newHost } = setUp(t);
  newHost();
  await assert.rejects(ensureHost(hostDir, 500, 10_000), /Another ADEPT host holds .* but does not answer/);
});

test("the key is not sent to a socket of another user", { skip: windows }, async t => {
  const foreign = ["/run/dbus/system_bus_socket", "/run/systemd/notify", "/var/run/mDNSResponder"].find(
    file => fs.existsSync(file) && fs.lstatSync(file).uid !== process.getuid!(),
  );
  if (!foreign) return t.skip("no such socket here");
  const { hostDir, write } = setUp(t);
  write("session.key", KEY);
  write("endpoint", foreign);
  await assert.rejects(HostClient.connect({ hostDir, transport: "ipc" }), /belongs to another user/);
});
