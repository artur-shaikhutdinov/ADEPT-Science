// @story US-108
// closeSession of the harness manager: the end of one session, whatever its agent is doing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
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
// cancel nor ends with its input or, on Linux and macOS, with a SIGTERM. Before anything else it connects to the test and
// sends its process ID. Once there is a file `silent`, a new agent answers nothing at all.
const AGENT = `
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { once } from "node:events";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("deaf-agent 1.0.0"); process.exit(0); }
const dir = path.dirname(process.argv[1]);
const silent = fs.existsSync(path.join(dir, "silent"));
const test = net.connect(Number(fs.readFileSync(path.join(dir, "port"), "utf8")), "127.0.0.1");
test.on("error", () => {});
test.write(JSON.stringify({ pid: process.pid, parent: process.ppid }));
await once(test, "data");
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
const out = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const print = process.argv.includes("--print");
if (print) out({ type: "assistant", message: { content: [{ text: "started" }] } });
createInterface({ input: process.stdin }).on("line", line => {
  if (print || silent) return;
  const { id, method, params } = JSON.parse(line);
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

type Agent = { pid: number; parent: number; connected: boolean };

async function setup(t: TestContext, transport: HarnessTransportKind) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-close-session-"));
  // The system closes the connection of an agent that has ended. The process ID alone does not tell: on a busy computer
  // Windows gives it to another process within seconds.
  const agents: Agent[] = [];
  const server = net.createServer(socket => {
    socket.on("error", () => {});
    socket.once("data", data => {
      const agent = { ...JSON.parse(data.toString()), connected: true };
      agents.push(agent);
      socket.on("close", () => (agent.connected = false));
      socket.write("go");
    });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  fs.writeFileSync(path.join(base, "port"), String((server.address() as net.AddressInfo).port));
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
  /** The agents that run. The process ID tells it at once, the connection a moment later. */
  const alive = () => agents.filter(a => a.connected && isProcessAlive(a.pid));
  t.after(async () => {
    await manager.closeAll();
    // Only what a failed test left.
    for (const { pid } of alive()) process.kill(pid, "SIGKILL");
    server.close();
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
  return { base, project, manager, modelHealth, agents, alive, start, turn };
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
    const { project, manager, alive, start, turn } = await setup(t, transport);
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
    assert.equal(alive().length, transport === "stream-json" ? 0 : 1);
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
  const { base, project, manager, modelHealth, agents, alive, start } = await setup(t, "acp");
  const sessionId = await start();
  fs.writeFileSync(path.join(base, "silent"), "");
  modelHealth.recordSuccess("acp:deaf", "default", "other");
  const { turnId } = await manager.sendTurn({ sessionId, prompt: "NO_MODEL", awaitCompletion: false });
  await until("the second agent starts", () => agents.length === 2);
  await manager.closeSession(sessionId);
  assert.deepEqual(alive(), []);
  // The end of the first agent's turn.
  assert.equal(project.turns.get(turnId)?.outcome, "failed");
  assert.equal(manager.hasActiveTurns(), false);
});

// A busy computer can bring this about too: taskkill lists the processes before the cmd.exe has started the agent, or it
// takes so long that only the cmd.exe is ended.
test(
  "closeSession also ends an agent whose cmd.exe has gone already",
  { skip: process.platform !== "win32" },
  async t => {
    const { manager, agents, alive, start } = await setup(t, "acp");
    const sessionId = await start();
    const other = await start();
    process.kill(agents[0].parent);
    await manager.closeSession(sessionId);
    assert.deepEqual(alive(), [agents[1]]);
    await manager.closeSession(other);
    assert.deepEqual(alive(), []);
  },
);
