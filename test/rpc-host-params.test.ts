// @story US-113
// The methods of the host itself, `host.ping`, `host.info` and `host.shutdown` (R3, #63): what every client may ask them,
// also one of another version, which starts or stops the host with them (`ensureHost` in client.ts).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { InMemoryKeychainBackend } from "../packages/harness/src/index.ts";
import type { ServiceError } from "../packages/contracts/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";

type Row = [label: string, params: unknown, meta: object | undefined, outcome: string];

/** What the clients of all versions send, and odd input. */
const ROWS: Row[] = [
  ["what the clients send", {}, undefined, "ok"],
  ["no params", null, undefined, "ok"],
  ["a field of a newer client", { reason: "update", force: true }, undefined, "ok"],
  ["a project that is not open", { projectId: "closed" }, { projectId: "closed" }, "ok"],
  ["IDs that are no text", { projectId: 5, requestId: [] }, { projectId: {}, requestId: 5 }, "ok"],
  ["params that are a text", "x", undefined, "INVALID_REQUEST"],
  ["params that are a list", [], undefined, "INVALID_REQUEST"],
];
const TRANSPORTS = ["ipc", "ws"] as const;

async function start(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-host-params-"));
  const hostDir = path.join(dir, "host");
  const options = { keychain: new InMemoryKeychainBackend(), daemonEntry: path.join(dir, "daemon.mjs") };
  const server = new HostServer(hostDir, { env: {}, homeDir: dir }, options);
  await server.listen();
  t.after(async () => {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const connect = async (transport: "ipc" | "ws") => {
    const { client } = await HostClient.connect({ hostDir, transport });
    t.after(() => client.close());
    /** Sends anything, whatever the types say. */
    const send = client.request.bind(client) as (
      method: string,
      params?: unknown,
      meta?: unknown,
    ) => Promise<RpcResult>;
    return send;
  };
  return { server, dir, connect };
}

const codeOf = (err: ServiceError) => err.failure.code;

test("host.ping and host.info answer every client, whatever is in the params", async t => {
  const { server, connect } = await start(t);
  for (const transport of TRANSPORTS) {
    const send = await connect(transport);
    for (const [label, params, meta, outcome] of ROWS) {
      const name = `${label} over ${transport}`;
      const ping = await send("host.ping", params, meta).then(a => (a.hostId === server.hostId ? "ok" : a), codeOf);
      assert.equal(ping, outcome, `host.ping: ${name}`);
      const info = await send("host.info", params, meta).then(a => (a.hostId === server.hostId ? "ok" : a), codeOf);
      assert.equal(info, outcome, `host.info: ${name}`);
    }
    assert.deepEqual(Object.keys(await send("host.ping")).sort(), ["hostId", "pid", "rss"]);
  }
});

test("host.info has a summary of each open project", async t => {
  const { server, dir, connect } = await start(t);
  const { projectId, root } = await server.openProject(path.join(dir, "project"));
  for (const transport of TRANSPORTS) {
    const { projects, inboxCount } = await (await connect(transport))("host.info");
    const [{ sequence, ...summary }, ...more] = projects;
    assert.deepEqual(more, []);
    assert.equal(typeof sequence, "number");
    assert.deepEqual(summary, {
      projectId,
      root,
      linkedManuscriptLab: false,
      activeRuns: false,
      activeTurns: false,
      pendingInboxCount: 0,
      trusted: true,
    });
    assert.equal(inboxCount, 0);
  }
});

test("host.shutdown stops the host for every client, whatever is in the params", async t => {
  for (const transport of TRANSPORTS)
    for (const [label, params, meta, outcome] of ROWS) {
      const name = `${label} over ${transport}`;
      const { server, connect } = await start(t);
      const send = await connect(transport);
      let closed = false;
      const close = server.close.bind(server);
      t.mock.method(server, "close", () => ((closed = true), close()));
      const answer = await send("host.shutdown", params, meta).then(
        a => (assert.deepEqual(a, { stopping: true }, name), "ok"),
        codeOf,
      );
      assert.equal(answer, outcome, name);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(closed, outcome === "ok", name);
    }
});

test("host.shutdown is refused while a project works, to every client", async t => {
  const { server, dir, connect } = await start(t);
  const { projectId } = await server.openProject(path.join(dir, "project"));
  const { projects } = server as unknown as { projects: Map<string, { demoBusy: boolean }> };
  const runtime = projects.get(projectId)!;
  runtime.demoBusy = true;
  const sends = await Promise.all(TRANSPORTS.map(connect));
  for (const send of sends) {
    await assert.rejects(send("host.shutdown"), (err: ServiceError) => {
      const { code, message } = err.failure;
      assert.deepEqual([code, message], ["ATTEMPT_ACTIVE", "Active work must finish or be cancelled before shutdown"]);
      return true;
    });
    assert.equal((await send("host.ping")).hostId, server.hostId);
  }
  runtime.demoBusy = false;
  assert.deepEqual(await sends[0]("host.shutdown"), { stopping: true });
});

test("a name that is no method is refused with the same words, to every client", async t => {
  const { connect } = await start(t);
  for (const transport of TRANSPORTS) {
    const send = await connect(transport);
    for (const method of ["host", "host.", "host.nope", "host.Ping", "toString", "constructor", "__proto__", ""])
      for (const params of [{}, "x"])
        await assert.rejects(send(method, params), (err: ServiceError) => {
          const { code, message } = err.failure;
          assert.deepEqual([code, message], ["INVALID_REQUEST", `Unsupported host method: ${method}`], transport);
          return true;
        });
  }
});
