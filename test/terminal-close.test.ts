// Closing a terminal ends its shell and what that has started, and no other process: Windows gives the PID of a process that
// has ended to the next one. 5 s after each close, node-pty ended whatever process had the PID of the shell by then.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { TerminalManager } from "../apps/server/src/terminal.ts";
import { isProcessAlive } from "../packages/execution/src/index.ts";

const until = async (what: string, ready: () => boolean) => {
  for (let i = 0; !ready(); i++) {
    assert.ok(i < 400, `${what} in time`);
    await pause(25);
  }
};

test("a closed terminal ends its processes, and nothing is ended by an old PID", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-terminal-close-"));
  const terminals = new TerminalManager("p", dir);
  t.after(() => {
    terminals.closeAll();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const { terminalId, pid } = terminals.open();
  fs.writeFileSync(
    path.join(dir, "child.mjs"),
    `import fs from "node:fs"; fs.writeFileSync("tmp", String(process.pid)); fs.renameSync("tmp", "pid"); setInterval(() => {}, 1000);`,
  );
  terminals.input(terminalId, `"${process.execPath}" child.mjs\n`);
  await until("The program starts", () => fs.existsSync(path.join(dir, "pid")));
  const child = Number(fs.readFileSync(path.join(dir, "pid"), "utf8"));
  assert.ok(isProcessAlive(child));

  const real = process.kill.bind(process);
  const late: [number, unknown][] = [];
  // Only the question whether a process is alive goes through.
  t.mock.method(process, "kill", (id: number, signal?: string | number) => {
    if (signal === 0) return real(id, 0);
    late.push([id, signal]);
    return true;
  });
  const waits: Array<() => void> = [];
  const { setTimeout: later } = globalThis;
  t.mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === 5000) waits.push(fn);
    return later(fn, ms === 5000 ? 0 : ms, ...args);
  }) as typeof setTimeout);
  assert.deepEqual(terminals.close(terminalId), { closed: true });
  if (process.platform === "win32") {
    await until("The shell and the program end", () => !isProcessAlive(pid) && !isProcessAlive(child));
    await pause(50);
    assert.deepEqual([waits.length, late], [0, []]);
  } else {
    // There node-pty signals the shell itself, at once and while it lives.
    assert.ok(late.every(([id]) => id === pid));
    t.mock.restoreAll();
    terminals.closeAll();
    for (const id of [pid, child]) if (isProcessAlive(id)) process.kill(id, "SIGKILL");
  }
});
