import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LiveKernel } from "../packages/execution/src/live-kernel.ts";

test("session accepts only the pending sequence and preserves split UTF-8 frames", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "adept-live-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const channel = new LiveKernel(),
    controller = new AbortController();
  await channel.attach(dir);
  const first = channel.request("k=4", controller.signal);
  await assert.rejects(channel.request("overlap", controller.signal), /unavailable/);
  for (const byte of Buffer.from('ignored\nADEPT_CELL=2:false\nADEPT_CELL=1:"период"\nADEPT_CELL=2:false\n'))
    channel.chunk(Buffer.from([byte]));
  assert.equal(await first, "период");
  const source = 'print("ψ")\n';
  const second = channel.request(source, controller.signal);
  const file = path.join(dir, "live-2.json");
  for (let i = 0; i < 200 && !(await fs.stat(file).catch(() => null)); i++) await delay(10);
  assert.equal(JSON.parse(await fs.readFile(file, "utf8")), source);
  channel.chunk(Buffer.from("ADEPT_CELL=1:false\nADEPT_CELL=2:true\n"));
  assert.equal(await second, true);
  channel.close(Error("closed"));
  await assert.rejects(channel.request("k", controller.signal), /unavailable/);
});
test("abort and protocol errors cannot become a successful output", async () => {
  for (const mode of ["abort", "exit", "invalid"]) {
    const channel = new LiveKernel(),
      controller = new AbortController();
    const first = channel.request("k=4", controller.signal);
    if (mode === "abort") controller.abort();
    if (mode === "exit") channel.close(Error("exit"));
    if (mode === "invalid") channel.chunk(Buffer.from("ADEPT_CELL=1:{\n"));
    await assert.rejects(first);
  }
});
