// Bounded startup RPC timeouts for ACP session/load and session/new (#208).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpTransport } from "../packages/harness/src/index.ts";

function writeMockAcp(dir: string, hangMethod: "session/load" | "session/new"): string {
  const script = path.join(dir, `hang-${hangMethod.replace("/", "-")}.mjs`);
  fs.writeFileSync(
    script,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
rl.on("line", line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  }
  if (msg.method === ${JSON.stringify(hangMethod)}) {
    return; // intentionally hang
  }
  if (msg.method === "session/new") {
    return send({ id: msg.id, result: { sessionId: "fresh-session-1" } });
  }
});
`,
    "utf8",
  );
  return script;
}

test("ACP session/load timeout falls back cleanly to session/new (#208)", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-acp-timeout-load-"));
  const script = writeMockAcp(dir, "session/load");
  const transport = new AcpTransport(process.execPath, [script], process.env, { startupTimeoutMs: 150 });
  t.after(async () => {
    await transport.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const started = await transport.start(dir, null, "supervised", { resumeThreadId: "old-session" });
  assert.equal(started.remoteSessionId, "fresh-session-1");
  assert.equal(started.resumed, undefined);
});

test("ACP session/new timeout rejects promptly and terminates the hung agent (#208)", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-acp-timeout-new-"));
  const script = writeMockAcp(dir, "session/new");
  const transport = new AcpTransport(process.execPath, [script], process.env, { startupTimeoutMs: 150 });
  t.after(async () => {
    await transport.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  await assert.rejects(() => transport.start(dir, null, "supervised"), /ACP RPC session\/new timed out after 150ms/);
});
