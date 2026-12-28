import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { WatchedProcess } from "./watched-process.ts";

function start() {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
  return { child, exited: once(child, "exit") };
}

test("a watched process runs until it ends, and is ended by kill()", async t => {
  const { child, exited } = start();
  t.after(() => child.kill("SIGKILL"));
  const watched = new WatchedProcess(child.pid!);
  assert.equal(watched.runs, true);
  assert.equal(await watched.ends(100), false);
  watched.kill();
  assert.equal(await watched.ends(), true);
  await exited;
  assert.equal(watched.runs, false);
});

test("a later process with the same ID is not the watched one, and is left alone", async t => {
  // Linux compares the start time that it has read itself, not a time of this clock.
  if (process.platform === "linux") return t.skip("the ID cannot be given again on purpose");
  const { child, exited } = start();
  t.after(() => child.kill("SIGKILL"));
  const watched = new WatchedProcess(child.pid!, Date.now() - 60_000);
  assert.equal(watched.runs, false);
  watched.kill();
  assert.equal(await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 300, "runs"))]), "runs");
});
