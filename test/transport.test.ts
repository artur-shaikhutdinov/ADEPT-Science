import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ensureHost, HostClient } from "../apps/server/src/index.ts";

async function hostCall(hostDir: string, method: string, params: Record<string, unknown> = {}, projectId?: string) {
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  try {
    return await client.requestByName(method, params, projectId ? { projectId } : undefined);
  } finally {
    client.close();
  }
}

for (const point of ["intent", "object", "event", "index", "ack"]) {
  test("service death before client acknowledgement at " + point, async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT обрыв "));
    const hostDir = path.join(base, "host");
    const root = path.join(base, "project");
    fs.mkdirSync(path.join(root, ".adept"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".adept", "sample-project.json"),
      JSON.stringify({ schema: 1, kind: "oscillator", testFixture: true }, null, 2),
      "utf8",
    );
    const runner = fileURLToPath(new URL("./serve-crash.ts", import.meta.url));
    const child = spawn(process.execPath, [runner, hostDir, root, point], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    const died = once(child, "exit");
    let recovered = false;
    try {
      const ready = await Promise.race([
        once(child, "message", { signal: AbortSignal.timeout(30000) }).then(([message]) => message),
        died.then(([code]) => {
          throw Error("Fixture exited before listen: " + code);
        }),
      ]);
      assert.equal(ready, "ready");
      assert.equal((await hostCall(hostDir, "host.ping")).pid, child.pid);
      await assert.rejects(hostCall(hostDir, "project.demo", {}, root));
      assert.equal((await died)[0], 73);

      await ensureHost(hostDir);
      recovered = true;
      const opened = await hostCall(hostDir, "host.projects.open", { root });
      const h = await hostCall(hostDir, "project.inspect", {}, opened.projectId);
      const incomplete = point === "intent" || point === "object";
      assert.equal(h.attempts.length, 1);
      assert.equal(h.attempts[0].execution, incomplete ? "incomplete" : "complete");
      if (incomplete) {
        await assert.rejects(hostCall(hostDir, "project.demo", {}, opened.projectId), /Interrupted attempt/);
        assert.deepEqual(await hostCall(hostDir, "project.inspect", {}, opened.projectId), h);
      } else if (point === "ack") {
        const replay = await hostCall(hostDir, "project.demo", {}, opened.projectId);
        assert.equal(replay.sequence, 18);
        assert.equal(replay.accepted, "R1");
        assert.equal(replay.attempts[0].artifactDigest, h.attempts[0].artifactDigest);
        assert.deepEqual(replay, await hostCall(hostDir, "project.demo", {}, opened.projectId));
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await died;
      }
      if (recovered) {
        try {
          await hostCall(hostDir, "host.shutdown");
        } catch {}
      }
      await wait(120);
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
    }
  });
}
