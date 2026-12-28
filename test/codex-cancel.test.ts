// Stopping a turn of Codex takes no longer than its limit, also if Codex does not answer (#206).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodexAppServerTransport } from "../packages/harness/src/index.ts";
import { agentProject, CODEX } from "./agent-fixture.ts";

test("a turn that Codex does not stop is unconfirmed after the limit, and one that it stops is cancelled", async t => {
  const { manager, project, start, event } = agentProject(t).open();
  const { sessionId } = await start({ profileId: CODEX });
  const run = async (prompt: string) => {
    const { turnId } = await manager.sendTurn({ sessionId, prompt, awaitCompletion: false });
    // Codex gives the ID that it wants to be stopped with together with the answer to the start.
    await event(ev => ev.type === "turn.started" && ev.turnId === turnId);
    while (!manager.readWire(sessionId, 0, 500).some(r => r.turnId === turnId && r.direction === "in"))
      await new Promise(resolve => setTimeout(resolve, 10));
    return turnId;
  };
  const slow = await run("[SLOW] count");
  assert.equal((await manager.cancelTurn(sessionId, slow)).outcome, "cancelled");

  const stubborn = await run("[STUBBORN_SLOW] count");
  const limit = AbortSignal.timeout(5000);
  const late = new Promise<never>((_, fail) => limit.addEventListener("abort", () => fail(new Error("No limit"))));
  const stopped = await Promise.race([manager.cancelTurn(sessionId, stubborn, 200), late]);
  assert.equal(stopped.outcome, "stop_unconfirmed");
  assert.equal(project.turns.get(stubborn)?.outcome, "stop_unconfirmed");
  assert.ok(manager.readWire(sessionId, 0, 500).some(r => JSON.stringify(r.packet).includes("turn/interrupt")));
});

test("cancelling a Codex turn before turn/start is answered still sends turn/interrupt (#208)", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-codex-early-cancel-"));
  const script = path.join(dir, "mock-codex.mjs");
  fs.writeFileSync(
    script,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
rl.on("line", line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: { capabilities: {} } });
  if (msg.method === "thread/start") return send({ id: msg.id, result: { thread: { id: "thr-1", model: "m1" } } });
  if (msg.method === "turn/start") {
    setTimeout(() => send({ id: msg.id, result: { turn: { id: "turn-remote-1" } } }), 120);
    return;
  }
  if (msg.method === "turn/interrupt") {
    send({ id: msg.id, result: {} });
    send({ method: "turn/completed", params: { turn: { id: msg.params.turnId, status: "interrupted" } } });
  }
});
`,
    "utf8",
  );
  const wire: unknown[] = [];
  const transport = new CodexAppServerTransport(process.execPath, [script], process.env);
  t.after(async () => {
    await transport.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  await transport.start(dir, null, "supervised", { onWire: (_dir, pkt) => wire.push(pkt) });
  const running = transport.runTurn({
    sessionId: "s1",
    turnId: "t1",
    prompt: "hello",
    model: null,
    permissionMode: "supervised",
    onEvent: () => {},
    onWire: (_dir, pkt) => wire.push(pkt),
    requestApproval: async () => "deny",
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  await transport.cancelTurn("t1");
  const result = await running;
  assert.equal(result.outcome, "cancelled");
  assert.ok(
    wire.some(pkt => (pkt as { method?: string })?.method === "turn/interrupt"),
    "expected turn/interrupt after delayed turn/start reply, got wire: " + JSON.stringify(wire),
  );
});
