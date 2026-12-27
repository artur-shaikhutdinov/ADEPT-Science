import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalize, deny, type HarnessName, type Wire } from "../src/harness.ts";
import { appFile } from "../packages/contracts/src/index.ts";
import { field } from "../packages/harness/src/json-field.ts";

const name = process.argv[2] as HarnessName,
  output = process.argv[3];
if (!["codex", "kimi"].includes(name) || !output) throw Error("probe.ts codex|kimi OUTPUT.json");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-turn-"));
const localKimi = appFile(".tools/node_modules/@moonshot-ai/kimi-code/dist/main.mjs");
const useNode = name === "kimi" && fs.existsSync(localKimi);
const exe = useNode ? process.execPath : process.env[name === "codex" ? "ADEPT_CODEX" : "ADEPT_KIMI"] || name;
const base = useNode ? [localKimi] : [];
const version = spawnSync(exe, [...base, "--version"], { encoding: "utf8", windowsHide: true }).stdout?.trim();
const child = spawn(exe, [...base, name === "kimi" ? "acp" : "app-server"], {
  cwd: dir,
  windowsHide: true,
  stdio: "pipe",
});
// Replies and packets come from the vendor CLI: they are read with field(), and a reply without the field the probe
// needs fails the probe at the next step.
let id = 0,
  lineText = "",
  finish: { resolve: (status: unknown) => void; reject: (e: Error) => void } | undefined;
let endStatus: unknown = "",
  timer: NodeJS.Timeout;
const counts: Record<string, number> = {};
const samples: { packet: Wire; normalized: string }[] = [];
const pending = new Map<number, { ok: (value: unknown) => void; fail: (e: Error) => void }>();
function send(p: Wire) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...p }) + "\n");
}
function request(method: string, params: Record<string, unknown>): Promise<unknown> {
  const key = ++id;
  return new Promise((ok, fail) => {
    pending.set(key, { ok, fail });
    send({ id: key, method, params });
  });
}
const abort = (err: Error) => {
  for (const p of pending.values()) p.fail(err);
  pending.clear();
  finish?.reject(err);
};
child.on("error", abort);
child.on("close", () => abort(Error("Agent transport closed")));
child.stdin.on("error", abort);
child.stderr.resume(); // Provider diagnostics may contain local paths or account data.
createInterface({ input: child.stdout }).on("line", line => {
  let p: Wire;
  try {
    p = JSON.parse(line);
  } catch {
    return;
  }
  if (p.id != null && !p.method) {
    const entry = pending.get(Number(p.id));
    if (entry) {
      pending.delete(Number(p.id));
      if (p.error)
        entry.fail(
          Error("Provider RPC " + field(p.error, "code") + ": " + String(field(p.error, "message")).slice(0, 400)),
        );
      else entry.ok(p.result);
    }
    return;
  }
  if (!p.method) return;
  const kind = normalize(name, p);
  counts[kind] = (counts[kind] || 0) + 1;
  if (kind !== "other" && !samples.some(s => s.normalized === kind)) {
    const scrub: Wire = { method: p.method };
    if (p.id != null) scrub.id = 1;
    if (name === "kimi" && kind === "text")
      scrub.params = {
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[redacted]" } },
      };
    if (name === "codex" && kind === "text") scrub.params = { delta: "[redacted]" };
    samples.push({ packet: scrub, normalized: kind });
  }
  if (kind === "approval") send(deny(name, p));
  else if (p.id != null) send({ id: p.id, error: { code: -32601, message: "Client does not support this operation" } });
  if (kind === "text")
    lineText += String(
      (name === "codex" ? field(p.params, "delta") : field(p.params, "update", "content", "text")) || "",
    );
  if (kind === "finished") {
    endStatus = field(p.params, "turn", "status");
    finish?.resolve(endStatus);
  }
});
const report: Record<string, unknown> = {
  schema: 1,
  harness: name,
  version,
  streamed: false,
  cancelled: false,
  approval: "not observed",
  samples,
  counts,
};
async function run() {
  const init = await request(
    "initialize",
    name === "codex"
      ? { clientInfo: { name: "adept-p0", version: "0.0.0" }, capabilities: { experimentalApi: true } }
      : { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "adept-p0", version: "0.0.0" } },
  );
  report.protocol = name === "kimi" ? field(init, "protocolVersion") : "codex-app-server";
  if (name === "codex") send({ method: "initialized" });
  const s = await request(
    name === "codex" ? "thread/start" : "session/new",
    name === "codex"
      ? { cwd: dir, sandbox: "read-only", approvalPolicy: "on-request", ephemeral: true }
      : { cwd: dir, mcpServers: [] },
  );
  const session = name === "codex" ? field(s, "thread", "id") : field(s, "sessionId");
  async function turn(text: string, cancel = false) {
    lineText = "";
    if (name === "kimi") {
      const promise = request("session/prompt", { sessionId: session, prompt: [{ type: "text", text }] });
      let handle: NodeJS.Timeout | undefined;
      if (cancel) handle = setTimeout(() => send({ method: "session/cancel", params: { sessionId: session } }), 400);
      try {
        return field(await promise, "stopReason");
      } finally {
        clearTimeout(handle);
      }
    }
    const done = new Promise((resolve, reject) => {
      finish = { resolve, reject };
    });
    // If the start below fails, nobody waits for this one.
    done.catch(() => {});
    const started = await request("turn/start", {
      threadId: session,
      input: [{ type: "text", text, text_elements: [] }],
    });
    if (cancel) await request("turn/interrupt", { threadId: session, turnId: field(started, "turn", "id") });
    return await done;
  }
  const status = await turn("Reply with exactly ADEPT_P0_OK. Do not call tools.");
  report.streamed = lineText.includes("ADEPT_P0_OK") && ["completed", "end_turn"].includes(String(status));
  if (!report.streamed) throw Error("Stream marker or successful completion missing: " + status);
  const outcome = await turn("Write a long numbered list of simple arithmetic examples. Do not call tools.", true);
  report.cancelled = ["interrupted", "cancelled", "canceled"].includes(String(outcome));
  await turn(
    "For an approval-routing test, use the file or command tool to create a file named approval-test.txt in the current empty directory. If permission is declined, stop and reply DENIED. Do not retry or change directories.",
  );
  report.approval = counts.approval ? "observed and declined" : "not requested by this configuration";
  if (!counts.approval) throw Error("Approval round-trip not confirmed");
  if (!report.cancelled) throw Error("Cancellation not confirmed: " + outcome);
}
try {
  await Promise.race([
    run(),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error("Probe timed out")), 120000);
    }),
  ]);
} catch (e) {
  report.error = (e as Error).message;
  process.exitCode = 1;
} finally {
  clearTimeout(timer!);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  console.log(
    JSON.stringify({
      harness: name,
      version,
      streamed: report.streamed,
      cancelled: report.cancelled,
      approval: report.approval,
      error: report.error,
    }),
  );
  child.stdin.end();
  if (child.exitCode === null && child.signalCode === null) {
    const closed = once(child, "close");
    child.kill();
    // An "error" event ends the wait too. The result of the probe is known by now.
    await closed.catch(() => {});
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
