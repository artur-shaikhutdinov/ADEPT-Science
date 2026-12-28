import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ensureHost, HostClient } from "../apps/server/src/index.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    if (process.platform === "linux" && /\) Z /.test(fs.readFileSync("/proc/" + pid + "/stat", "utf8"))) return false;
    return true;
  } catch {
    return false;
  }
}

test("independent clients replay 100,000 exact lines and cancel the worker and grandchild [US-001][US-113]", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "Проект P0 "));
  const hostDir = path.join(base, "host");
  const root = path.join(base, "project");
  fs.mkdirSync(root, { recursive: true });
  let service = 0;

  const cli = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, [CLI, args[0], root, ...args.slice(1)], {
        encoding: "utf8",
        env: { ...process.env, ADEPT_HOST_DIR: hostDir },
        windowsHide: true,
      }),
    );

  try {
    await ensureHost(hostDir);
    const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
    try {
      service = (await client.request("host.ping")).pid;
      const opened = await client.request("host.projects.open", { root });
      assert.equal(cli("ping").pid, service);

      const first = await client.request("jobs.load", { count: 100000, delay: 1 }, { projectId: opened.projectId });
      assert.equal(cli("job").id, first.id);
      let cursor = 0;
      for (let n = 0; n < 400 && cursor < 100000; n++) {
        const page = await client.request(
          "jobs.lines",
          { jobId: first.id, from: cursor, limit: 5000 },
          { projectId: opened.projectId },
        );
        for (const value of page.lines) assert.equal(value, String(cursor++).padStart(6, "0"));
        await pause(10);
      }
      assert.equal(cursor, 100000);
      for (
        let n = 0;
        n < 100 && (await client.request("jobs.status", {}, { projectId: opened.projectId }))!.state === "running";
        n++
      ) {
        await pause(20);
      }
      assert.equal(cli("job").state, "completed");

      const second = cli("load", "100000", "50");
      let job: any;
      for (let n = 0; n < 100; n++) {
        job = await client.request("jobs.status", {}, { projectId: opened.projectId });
        if (job.grandchild) break;
        await pause(20);
      }
      assert.ok(job.grandchild && alive(job.grandchild));
      assert.ok(alive(job.pid));
      cli("cancel", second.id);
      for (let n = 0; n < 150 && (alive(job.pid) || alive(job.grandchild)); n++) await pause(20);
      assert.ok(!alive(job.pid) && !alive(job.grandchild));
      assert.equal(cli("job").state, "cancelled");
    } finally {
      client.close();
    }
  } finally {
    if (service) {
      try {
        const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
        await client.request("host.shutdown");
        client.close();
      } catch {}
      for (let n = 0; n < 100 && alive(service); n++) await pause(30);
    }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
  }
});
