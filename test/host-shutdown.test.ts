// What HostServer.close() leaves behind in the process.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { HostServer } from "../apps/server/src/index.ts";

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
