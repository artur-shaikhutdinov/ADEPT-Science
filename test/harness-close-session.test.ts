// closeSession of the harness manager: the end of one session, whatever its agent is doing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultHostConfig, type HarnessProfile, type HarnessTransportKind } from "../packages/contracts/src/index.ts";
import { isProcessAlive } from "../packages/execution/src/index.ts";
import {
  BUILTIN_HARNESS_PROFILES,
  HarnessManager,
  ModelHealthStore,
  type ProfileStore,
} from "../packages/harness/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

type TestContext = { after: (fn: () => unknown) => void };

// An agent for all three protocols that does what it is told by the first word of the prompt, and then neither answers a
// cancel nor ends with its input or, on Linux and macOS, with a SIGTERM. It leaves a file named after its process ID. Once
// there is a file `silent`, a new agent answers nothing at all.
const AGENT = `
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("deaf-agent 1.0.0"); process.exit(0); }
const pids = path.join(path.dirname(process.argv[1]), "pids");
const silent = fs.existsSync(path.join(pids, "..", "silent"));
fs.writeFileSync(path.join(pids, String(process.pid)), "");
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
const out = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
if (process.argv.includes("--print")) out({ type: "assistant", message: { content: [{ text: "started" }] } });
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (silent) return;
  if (method === "session/new") out({ id, result: { sessionId: "s", models: { currentModelId: "first" } } });
  else if (method === "thread/start") out({ id, result: { thread: { id: "t" } } });
  else if (method === "session/prompt") {
    const text = params.prompt[0].text;
    if (text.startsWith("NO_MODEL")) out({ id, error: { code: -1, message: "unknown model" } });
    else if (text.startsWith("OK")) out({ id, result: { stopReason: "end_turn" } });
    else out({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "started" } } } });
  } else if (method === "turn/start") {
    out({ id, result: { turn: { id: "1" } } });
    out({ method: "item/agentMessage/delta", params: { delta: "started" } });
  } else if (id != null && method !== "turn/interrupt") out({ id, result: {} });
});
`;

function setup(t: TestContext, transport: HarnessTransportKind) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-close-session-"));
  const pidDir = path.join(base, "pids");
  fs.mkdirSync(pidDir);
  const script = path.join(base, "agent.mjs");
  // Executable: on Linux and macOS a program without this bit counts as not installed.
  fs.writeFileSync(script, AGENT, { mode: 0o755 });
  let executable = script;
  if (process.platform === "win32") {
    // As npm installs a CLI: the agent is the child of a cmd.exe.
    executable = path.join(base, "agent.cmd");
    fs.writeFileSync(executable, `@"${process.execPath}" "${script}" %*\r\n`);
  }
  const profile: HarnessProfile = {
    ...BUILTIN_HARNESS_PROFILES.find(p => p.id === "codex")!,
    id: "acp:deaf",
    transport,
    executable,
    arguments: transport === "stream-json" ? ["--print"] : [],
    envRefs: [],
  };
  const store = { get: (id: string) => (id === profile.id ? profile : undefined), list: () => [profile] };
  const project = new Project(path.join(base, "proj"));
  const modelHealth = new ModelHealthStore(null);
  const manager = new HarnessManager(
    project,
    store as unknown as ProfileStore,
    { homeDir: base },
    { modelHealth, getPolicy: () => ({ ...defaultHostConfig(), allowFallbackToVerifiedModel: true }) },
  );
  const pids = () => fs.readdirSync(pidDir).map(Number);
  t.after(async () => {
    await manager.closeAll();
    // Only what a failed test left.
    for (const pid of pids()) if (isProcessAlive(pid)) process.kill(pid, "SIGKILL");
    project.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const start = async () =>
    (await manager.startSession({ profileId: profile.id, allowUnverifiedAuth: true })).sessionId;
  /** Starts a turn, and waits until the agent has said something. */
  const turn = async (sessionId: string) => {
    const said = new Promise<void>(resolve => {
      const off = manager.onEvent(ev => {
        if (ev.type !== "text.delta") return;
        off();
        resolve();
      });
    });
    const { turnId } = await manager.sendTurn({ sessionId, prompt: "WAIT", awaitCompletion: false });
    await said;
    return turnId;
  };
  return { base, project, manager, modelHealth, pids, start, turn };
}

async function until(what: string, ready: () => boolean) {
  for (let i = 0; i < 1000; i++) {
    if (ready()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail("Timed out: " + what);
}

for (const transport of ["acp", "codex-app-server", "stream-json"] as const) {
  test(`${transport}: closeSession ends an agent that does not react, and its turn as cancelled`, async t => {
    const { project, manager, pids, start, turn } = setup(t, transport);
    const sessionId = await start();
    const other = await start();
    const turnId = await turn(sessionId);
    const types = project.events.length;
    await manager.queueTurn({ sessionId, prompt: "Must not start" });

    const closing = manager.closeSession(sessionId);
    const again = manager.closeSession(sessionId);
    for (const send of ["sendTurn", "queueTurn", "steerTurn"] as const) {
      await assert.rejects(manager[send]({ sessionId, prompt: "Too late" }), /No active live session/, send);
    }
    await again;
    assert.equal(manager.hasActiveTurns(), false);
    // The other ACP or Codex session has an agent of its own; a stream-json agent lives only as long as its turn.
    const alive = pids().filter(isProcessAlive);
    assert.equal(alive.length, transport === "stream-json" ? 0 : 1);
    await closing;

    assert.equal(project.turns.get(turnId)?.outcome, "cancelled");
    assert.deepEqual(
      project.events.slice(types).map(e => e.type),
      ["TurnCompleted"],
    );
    assert.deepEqual(
      manager.listSessions().map(s => [s.sessionId, s.live]),
      [
        [sessionId, false],
        [other, true],
      ],
    );
    assert.ok(manager.readWire(sessionId).length > 0, "the wire log stays");
    await manager.closeSession(sessionId);
    await manager.closeSession("unknown");
  });
}

test("closeSession also ends the agent that is just starting for another model", async t => {
  const { base, project, manager, modelHealth, pids, start } = setup(t, "acp");
  const sessionId = await start();
  fs.writeFileSync(path.join(base, "silent"), "");
  modelHealth.recordSuccess("acp:deaf", "default", "other");
  const { turnId } = await manager.sendTurn({ sessionId, prompt: "NO_MODEL", awaitCompletion: false });
  await until("the second agent starts", () => pids().length === 2);
  await manager.closeSession(sessionId);
  assert.deepEqual(pids().filter(isProcessAlive), []);
  // The end of the first agent's turn.
  assert.equal(project.turns.get(turnId)?.outcome, "failed");
  assert.equal(manager.hasActiveTurns(), false);
});
