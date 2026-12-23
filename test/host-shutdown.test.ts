// What HostServer.close() and the harness probes leave behind in the process.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { Zotero } from "../apps/server/src/zotero.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";

type TestContext = { after: (fn: () => unknown) => void };

function tempDir(t: TestContext): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-host-shutdown-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 }));
  return base;
}

test("close() writes what the streams still hold and stops their notifications", async t => {
  const base = tempDir(t);
  const root = path.join(base, "proj");
  const server = new HostServer(path.join(base, "host"));
  await server.listen();
  const { streams } = server.openProject(root);
  let notified = 0;
  streams.subscribe("wire-s1", () => notified++);
  const line = "x".repeat(99) + "\n";
  for (let i = 0; i < 2000; i++) streams.append("wire-s1", line);

  await server.close();
  assert.equal(fs.statSync(path.join(root, ".adept", "streams", "wire-s1.log")).size, 2000 * line.length);
  const atClose = notified;
  await pause(200);
  assert.equal(notified, atClose, "no subscriber is called after close()");
});

test("close() releases the host lock when the Zotero store fails to close", async t => {
  const hostDir = path.join(tempDir(t), "host");
  const server = new HostServer(hostDir);
  const close = Zotero.prototype.close;
  const failing = mock.method(Zotero.prototype, "close", function (this: Zotero) {
    close.call(this);
    throw new Error("disk I/O error");
  });
  await server.close();
  assert.equal(failing.mock.callCount(), 1);
  failing.mock.restore();

  const next = new HostServer(hostDir);
  await next.close();
});

/** The timers that keep the process alive. */
const activeTimers = () => process.getActiveResourcesInfo().filter(name => name === "Timeout").length;

for (const method of ["harness.conformance.run", "harness.live.probe"]) {
  test(`${method} leaves no timer that keeps the process alive`, async t => {
    const before = activeTimers();
    const base = tempDir(t);
    const hostDir = path.join(base, "host");
    const server = new HostServer(hostDir);
    t.after(() => server.close());
    await server.listen();
    const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
    t.after(() => client.close());
    const { projectId } = server.openProject(path.join(base, "proj"));
    await client.request("harness.profile.register", {
      profile: {
        id: "acp:mock",
        name: "Mock ACP",
        builtin: false,
        tier: "experimental",
        transport: "acp",
        executable: process.execPath,
        arguments: [MOCK_ACP_SCRIPT],
        envRefs: [],
      },
    });
    const answer = await client.request<{
      diagnostic: { conformancePassed?: boolean; liveVerified?: boolean };
    }>(method, { profileId: "acp:mock", timeoutMs: 60_000 }, { projectId });
    const { conformancePassed, liveVerified } = answer.diagnostic;
    assert.equal(method === "harness.live.probe" ? liveVerified : conformancePassed, true, JSON.stringify(answer));
    client.close();
    await server.close();
    // Closing an agent may take a few seconds; the timers under test run for 45 s and 60 s.
    for (let i = 0; i < 50 && activeTimers() > before; i++) await pause(200);
    assert.ok(activeTimers() <= before, `${activeTimers() - before} timers left`);
  });
}
