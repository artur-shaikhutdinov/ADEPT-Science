// ensureHost(): how a client starts the daemon when another host is stopping or starting in the same folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess } from "node:child_process";
import diagnostics from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { ensureHost, HostClient, HostServer, readHostConnectionInfo } from "../apps/server/src/index.ts";

type TestContext = { after: (fn: () => unknown) => void };

/** A folder for a host. At the end of the test, the daemons that ensureHost() started are stopped. */
function setUp(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-ensure-host-"));
  const daemons: ChildProcess[] = [];
  const onSpawn = (message: unknown) => {
    daemons.push((message as { process: ChildProcess }).process);
  };
  diagnostics.subscribe("child_process", onSpawn);
  t.after(async () => {
    diagnostics.unsubscribe("child_process", onSpawn);
    for (const daemon of daemons) {
      if (!running(daemon)) continue;
      daemon.kill();
      await once(daemon, "exit");
    }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  return { hostDir: path.join(base, "host"), daemons };
}

const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

test("clients that start a host while the old one still holds the lock get one working host", async t => {
  const { hostDir, daemons } = setUp(t);
  // Like a host in close(): it does not listen, but its lock is not free yet.
  const old = new HostServer(hostDir);
  const clients = Promise.all([ensureHost(hostDir), ensureHost(hostDir)]);
  clients.catch(() => {});
  try {
    while (daemons.length < 2) await pause(10);
    // The lock is released only after both daemons have been refused.
    await Promise.all(daemons.slice().map(daemon => once(daemon, "exit")));
  } finally {
    await old.close();
  }
  await clients;

  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  const { pid } = await client.request<{ pid: number }>("host.ping");
  client.close();
  assert.equal(pid, readHostConnectionInfo(hostDir).pid);
  // A daemon that came second may still be on its way to the refusal.
  await Promise.all(daemons.filter(d => d.pid !== pid && running(d)).map(daemon => once(daemon, "exit")));
  assert.deepEqual(
    daemons.filter(running).map(daemon => daemon.pid),
    [pid],
  );
});

/** Makes every Node process that starts during the test wait before it loads its script, like a slow computer. */
function slowStart(t: TestContext, dir: string, ms: number) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "slow.mjs");
  fs.writeFileSync(file, `await new Promise(resolve => setTimeout(resolve, ${ms}));\n`);
  const before = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--import ${pathToFileURL(file).href}`;
  t.after(() => {
    if (before === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = before;
  });
}

test("a daemon that is stopped during its start is reported soon, not after the full 30 s", async t => {
  const { hostDir, daemons } = setUp(t);
  slowStart(t, path.dirname(hostDir), 60_000);
  const client = ensureHost(hostDir);
  client.catch(() => {});
  while (daemons.length === 0) await pause(10);
  const stopped = performance.now();
  daemons[0].kill();
  await assert.rejects(client, /ended during its start \((SIGTERM|exit code \d+)\)/);
  assert.ok(performance.now() - stopped < 10_000);
  assert.equal(daemons.length, 1, "it is not started again: somebody stopped it");
});

test("a daemon that starts slowly is waited for", async t => {
  const { hostDir, daemons } = setUp(t);
  slowStart(t, path.dirname(hostDir), 4_000);
  await ensureHost(hostDir);
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  assert.equal((await client.request<{ pid: number }>("host.ping")).pid, daemons[0].pid);
  client.close();
  assert.equal(daemons.length, 1);
});

test("an error of the starting host is reported at once, without another try", async t => {
  const { hostDir, daemons } = setUp(t);
  fs.mkdirSync(hostDir, { recursive: true });
  fs.writeFileSync(path.join(hostDir, "host.lock.sqlite"), "not a database ".repeat(100));
  await assert.rejects(ensureHost(hostDir), /file is not a database/);
  assert.equal(daemons.length, 1);
});
