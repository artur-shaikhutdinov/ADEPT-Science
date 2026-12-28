// @story US-108
// An agent that has ended answers nothing, so its turn must end too: at once, with the reason, and in the journal. A full
// test run once stood still for hours, because an agent had ended between the start of its session and the first prompt.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HarnessProfile, HarnessTransportKind, NormalizedTurnEvent } from "../packages/contracts/src/index.ts";
import { WatchedProcess } from "./watched-process.ts";
import { HarnessManager, type ProfileStore } from "../packages/harness/src/index.ts";
import { AcpTransport } from "../packages/harness/src/transports/acp.ts";
import { CodexAppServerTransport } from "../packages/harness/src/transports/codex.ts";
import type { AgentDecision } from "../packages/harness/src/transports/types.ts";
import { Project } from "../packages/storage/src/index.ts";

type TestContext = { after: (fn: () => unknown) => void };

// An ACP and Codex agent in one. It does what the prompt says: `die` ends it in the middle of the turn, `ask` lets it ask
// for a permission first, and with `child` it leaves a process that holds its stderr. A line `end` ends it while it is idle.
const AGENT = `
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("mortal-agent 1.0.0"); process.exit(0); }
const out = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let codex = false;
const say = text => out(codex
  ? { method: "item/agentMessage/delta", params: { delta: text } }
  : { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text } } } });
function prompt(text, finish) {
  if (text === "die") { say("half"); process.stdout.write("", () => process.exit(7)); }
  else if (text === "child") {
    const args = ["-e", "setTimeout(() => {}, 60000)"];
    const left = spawn(process.execPath, args, { detached: true, stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
    say(String(left.pid));
    process.stdout.write("", () => process.exit(7));
  } else if (text === "ask") {
    out(codex
      ? { id: "p", method: "item/commandExecution/requestApproval", params: { command: "ls" } }
      : { id: "p", method: "session/request_permission", params: { toolCall: { toolCallId: "1", title: "ls" }, options: [] } });
  } else if (text !== "wait") { say("done"); finish(); }
}
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "end") process.exit(7);
  else if (method === "session/new") out({ id, result: { sessionId: "s" } });
  else if (method === "thread/start") { codex = true; out({ id, result: { thread: { id: "t" } } }); }
  else if (method === "session/prompt") prompt(params.prompt[0].text, () => out({ id, result: { stopReason: "end_turn" } }));
  else if (method === "turn/start") {
    out({ id, result: { turn: { id: "1" } } });
    prompt(params.input[0].text, () => out({ method: "turn/completed", params: { turn: { status: "completed" } } }));
  } else if (id != null) out({ id, result: {} });
});
`;

/** Fails instead of waiting for ever: that is the defect. */
async function inTime<T>(what: string, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new Error(`${what} does not end`)), 20_000);
  });
  return await Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function tempDir(t: TestContext, close: () => unknown) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-agent-gone-"));
  const script = path.join(dir, "agent.mjs");
  fs.writeFileSync(script, AGENT, { mode: 0o755 });
  t.after(async () => {
    await close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  return { dir, script };
}

const childOf = (transport: unknown) => (transport as { child: ChildProcess }).child;

/** Ends the agent of a transport while it has nothing to do, and waits for `event` of its process. */
async function endIdle(transport: unknown, event: "exit" | "close" = "close") {
  const child = childOf(transport);
  const ended = once(child, event);
  child.stdin!.write('{"method":"end"}\n');
  await inTime("The agent", ended);
}

async function startTransport(t: TestContext, kind: "acp" | "codex") {
  const { script } = tempDir(t, () => transport.close());
  const transport = new (kind === "acp" ? AcpTransport : CodexAppServerTransport)(script, [], process.env);
  await transport.start(os.tmpdir(), null, "supervised");
  const events: NormalizedTurnEvent[] = [];
  const sent: unknown[] = [];
  const run = (prompt: string, requestApproval: () => Promise<AgentDecision> = async () => "deny") =>
    inTime(
      "The turn",
      transport.runTurn({
        sessionId: "s1",
        turnId: "t1",
        prompt,
        model: null,
        permissionMode: "supervised",
        onEvent: e => events.push(e),
        onWire: (dir, packet) => dir === "out" && sent.push(packet),
        requestApproval,
      }),
    );
  return { transport, run, events, sent };
}

const GONE = "The agent had already ended (exit code 7), so it did not get this message";

for (const kind of ["acp", "codex"] as const) {
  const closed = kind === "acp" ? "ACP agent transport closed" : "Codex app-server transport closed";

  for (const event of ["exit", "close"] as const) {
    test(`${kind}: a turn after the agent has ended while idle fails at once (${event})`, async t => {
      const { transport, run, events, sent } = await startTransport(t, kind);
      assert.equal((await run("hello")).outcome, "completed");
      assert.equal(transport.gone, null);
      events.length = sent.length = 0;
      await endIdle(transport, event);
      for (let i = 0; i < 2; i++) {
        const { outcome, error } = await run("hello");
        assert.deepEqual([outcome, error], ["failed", GONE]);
      }
      assert.deepEqual(
        events.map(e => [e.type, "error" in e ? e.error : undefined]),
        [1, 2].flatMap(() => [
          ["turn.started", undefined],
          ["turn.completed", GONE],
        ]),
      );
      assert.deepEqual(sent, [], "the wire log has no message that nobody got");
      await inTime("The cancel", transport.cancelTurn("t1"));
      await inTime("The close", transport.close());
      // Not even now does a turn wait.
      assert.equal((await run("hello")).outcome, "failed");
    });
  }

  test(`${kind}: an agent that ends in the middle of a turn ends it as before`, async t => {
    const { transport, run } = await startTransport(t, kind);
    const { outcome, error, text } = await run("die");
    assert.deepEqual([outcome, error, text], ["failed", closed, "half"]);
    assert.equal((await run("hello")).error, GONE);
    await inTime("The close", transport.close());
  });

  test(`${kind}: a turn ends with its agent, also if a process that the agent has started goes on`, async t => {
    const { run } = await startTransport(t, kind);
    const { outcome, error, text } = await run("child");
    const child = new WatchedProcess(Number(text));
    const alive = child.runs;
    child.kill();
    assert.deepEqual([outcome, error, alive], ["failed", closed, true]);
  });

  test(`${kind}: an answer to a request of an agent that has ended harms nothing`, async t => {
    const { transport, run } = await startTransport(t, kind);
    const { promise: decision, resolve: decide } = Promise.withResolvers<AgentDecision>();
    const { outcome, error } = await run("ask", () => {
      childOf(transport).kill();
      return decision;
    });
    assert.deepEqual([outcome, error], ["failed", closed]);
    decide("allow-once");
    await decision;
    assert.equal((await run("hello")).outcome, "failed");
    await inTime("The cancel", transport.cancelTurn("t1"));
  });

  test(`${kind}: a cancelled turn whose agent ends is cancelled`, async t => {
    const { transport, run } = await startTransport(t, kind);
    const turn = run("wait");
    await transport.cancelTurn("t1");
    childOf(transport).kill();
    assert.equal((await turn).outcome, "cancelled");
  });
}

async function setup(t: TestContext, transport: HarnessTransportKind) {
  const { dir, script } = tempDir(t, async () => {
    await manager.closeAll();
    project.close();
  });
  const profile: HarnessProfile = {
    id: "acp:mortal",
    name: "Mortal",
    builtin: false,
    tier: "experimental",
    transport,
    executable: script,
    arguments: [],
    envRefs: [],
  };
  const project = new Project(path.join(dir, "proj"));
  const chat: unknown[][] = [];
  const manager = new HarnessManager(
    project,
    {
      get: (id: string) => (id === profile.id ? profile : undefined),
      list: () => [profile],
    } as unknown as ProfileStore,
    { homeDir: dir, env: process.env },
    { onTurnEnded: ({ result }) => chat.push([result.turnId, result.outcome, result.error]) },
  );
  const start = async (cwd?: string) =>
    (await manager.startSession({ profileId: profile.id, allowUnverifiedAuth: true, ...(cwd ? { cwd } : {}) }))
      .sessionId;
  const send = async (sessionId: string, turnId: string, prompt = "hello") =>
    (await inTime(
      "The turn",
      manager.sendTurn({ sessionId, turnId, threadId: "chat", prompt, awaitCompletion: true }),
    )) as { outcome: string; error?: string; errorCode?: string };
  return {
    dir,
    project,
    manager,
    chat,
    start,
    send,
    /** The ends of turns in the journal. */
    ends: () =>
      project.events.filter(e => e.type === "TurnCompleted").map(e => [e.data.turnId, e.data.outcome, e.data.error]),
    live: (sessionId: string) => manager.listSessions().find(s => s.sessionId === sessionId)?.live,
    transportOf: (sessionId: string) => manager["sessions"].get(sessionId)!.transport,
  };
}

for (const kind of ["acp", "codex-app-server"] as const) {
  test(`${kind}: the journal gets the end of the turn, the session is closed, and a new one goes on`, async t => {
    const { manager, start, send, ends, live, transportOf } = await setup(t, kind);
    const sessionId = await start();
    await send(sessionId, "t1");
    const transport = transportOf(sessionId);
    await endIdle(transport);
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const close = transport.close.bind(transport);
    transport.close = () => held.then(close);
    const { outcome, error, errorCode } = await send(sessionId, "t2");
    assert.deepEqual([outcome, error, errorCode], ["failed", GONE, "AGENT_GONE"]);
    assert.deepEqual(ends(), [
      ["t1", "completed", undefined],
      ["t2", "failed", GONE],
    ]);
    assert.deepEqual(manager.runningTurns(), []);
    // Already now, although its end takes a moment: a window that asks starts another session for its next message.
    assert.equal(manager["sessions"].has(sessionId), true);
    assert.equal(live(sessionId), false);
    release();
    await assert.rejects(send(sessionId, "t3"), /No active live session/);
    const next = await start();
    assert.equal((await send(next, "t4")).outcome, "completed");
    assert.equal(live(next), true);
  });
}

test("messages that wait for an agent that has ended each get a failed answer in the chat, and then the session is closed", async t => {
  const { manager, start, send, ends, chat, live } = await setup(t, "acp");
  const sessionId = await start();
  const turn = send(sessionId, "t1", "wait");
  for (const turnId of ["t2", "t3"]) {
    await manager.queueTurn({ sessionId, turnId, threadId: "chat", prompt: "hello", awaitCompletion: false });
  }
  const last = new Promise<void>(resolve => {
    manager.onEvent(ev => ev.type === "turn.completed" && ev.turnId === "t3" && resolve());
  });
  childOf(manager["sessions"].get(sessionId)!.transport).kill();
  const { error, errorCode } = await turn;
  assert.deepEqual([error, errorCode], ["ACP agent transport closed", "AGENT_GONE"]);
  await inTime("The queue", last);
  await inTime("The session", manager.closeSession(sessionId));
  assert.deepEqual(
    ends().map(([turnId, outcome]) => [turnId, outcome]),
    [
      ["t1", "failed"],
      ["t2", "failed"],
      ["t3", "failed"],
    ],
  );
  assert.deepEqual(chat, ends());
  assert.equal(live(sessionId), false);
});

test("a steering message to an agent that has ended gets a failed answer, and then the session is closed", async t => {
  const { manager, start, ends, live, transportOf } = await setup(t, "acp");
  const sessionId = await start();
  await endIdle(transportOf(sessionId));
  const answer = manager.steerTurn({ sessionId, turnId: "t1", prompt: "hello", awaitCompletion: true });
  assert.equal(((await inTime("The turn", answer)) as { outcome: string }).outcome, "failed");
  assert.deepEqual(ends(), [["t1", "failed", GONE]]);
  assert.equal(live(sessionId), false);
});

test("stream-json: a turn whose agent cannot be started ends as failed, also in the journal", async t => {
  const { dir, start, send, ends, live } = await setup(t, "stream-json");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd);
  const sessionId = await start(cwd);
  fs.rmdirSync(cwd);
  const { outcome, error, errorCode } = await send(sessionId, "t1");
  // The window says with the other code that the next agent may not remember the chat. Here nothing was lost.
  assert.deepEqual([outcome, errorCode === "AGENT_GONE"], ["failed", false]);
  assert.match(error!, /^The agent could not be started: spawn .*ENOENT/);
  assert.deepEqual(ends(), [["t1", "failed", error]]);
  assert.equal(live(sessionId), true, "each turn starts an agent of its own");
});
