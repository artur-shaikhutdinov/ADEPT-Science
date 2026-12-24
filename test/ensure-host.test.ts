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

test("an error of the starting host is reported at once, without another try", async t => {
  const { hostDir, daemons } = setUp(t);
  fs.mkdirSync(hostDir, { recursive: true });
  fs.writeFileSync(path.join(hostDir, "host.lock.sqlite"), "not a database ".repeat(100));
  await assert.rejects(ensureHost(hostDir), /file is not a database/);
  assert.equal(daemons.length, 1);
});
