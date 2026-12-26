// A message of an agent with a field of the wrong type, or one that cannot be handled at all, must not end the host.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { HostClient } from "../apps/server/src/index.ts";
import {
  defaultHostConfig,
  type CustomAcpProfileInput,
  type HarnessProfile,
  type NormalizedTurnEvent,
  type PermissionMode,
} from "../packages/contracts/src/index.ts";
import {
  BUILTIN_HARNESS_PROFILES,
  discoverHarnessModels,
  HarnessManager,
  parseAcpSessionModels,
  type ProfileStore,
} from "../packages/harness/src/index.ts";
import { textOf } from "../packages/harness/src/json-field.ts";
import { AcpTransport } from "../packages/harness/src/transports/acp.ts";
import { CodexAppServerTransport } from "../packages/harness/src/transports/codex.ts";
import { StreamJsonTransport } from "../packages/harness/src/transports/stream-json.ts";
import type { AgentDecision, ApprovalPromptRequest } from "../packages/harness/src/transports/types.ts";
import { Project } from "../packages/storage/src/index.ts";

type TestContext = { after: (fn: () => unknown) => void };

/** `String` throws a TypeError on this value, which any agent can send. */
const BAD = { toString: 1 };
const SHOWN = "[object Object]";
/** Too deep for `JSON.stringify` and for the scrubbing of the wire log, but not for `JSON.parse`. */
const DEEP = "[".repeat(100_000) + "]".repeat(100_000);
const NOT_HANDLED = /^A message of the agent could not be handled: Maximum call stack size exceeded$/;

// An ACP and Codex agent in one. The text of a prompt is a JSON object: it prints `lines`, waits for `answers` answers of
// the client, whose content it repeats as text, and ends the turn, unless one of the lines did (`end: false`).
const AGENT = `
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("odd-agent 1.0.0"); process.exit(0); }
const out = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let codex = false, waiting = 0, end = () => {};
const say = text => out(codex
  ? { method: "item/agentMessage/delta", params: { delta: text } }
  : { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text } } } });
function prompt(text, finish) {
  const plan = JSON.parse(text);
  for (const line of plan.lines) { process.stdout.write(line + "\\n"); say("."); }
  waiting = plan.answers ?? 0;
  end = plan.end === false ? () => {} : finish;
  if (!waiting) end();
}
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params, result, error } = JSON.parse(line);
  if (!method) {
    say(JSON.stringify([id, result ?? error]));
    if (--waiting === 0) end();
  } else if (method === "session/new") out({ id, result: { sessionId: "s" } });
  else if (method === "thread/start") { codex = true; out({ id, result: { thread: { id: "t" } } }); }
  else if (method === "session/prompt") prompt(params.prompt[0].text, () => out({ id, result: { stopReason: "end_turn" } }));
  else if (method === "turn/start") {
    out({ id, result: { turn: { id: "1" } } });
    prompt(params.input[0].text, () => out({ method: "turn/completed", params: { turn: { status: "completed" } } }));
  } else if (id != null) out({ id, result: {} });
});
`;

/** A folder that is removed at the end, after `close`: Windows keeps the files of an open project. */
function tempDir(t: TestContext, close: () => unknown = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-malformed-"));
  t.after(async () => {
    await close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  return dir;
}

function writeScript(dir: string, text = AGENT) {
  const script = path.join(dir, "agent.mjs");
  // Executable: on Linux and macOS a program without this bit counts as not installed.
  fs.writeFileSync(script, text, { mode: 0o755 });
  return script;
}

type Plan = { lines: string[]; answers?: number; end?: boolean };

/** A started transport and a function that runs a turn with it. Like the host, `onWire` writes each message as JSON. */
async function startTransport(t: TestContext, kind: "acp" | "codex") {
  const script = writeScript(tempDir(t, () => transport.close()));
  const transport = new (kind === "acp" ? AcpTransport : CodexAppServerTransport)(script, [], process.env);
  await transport.start(os.tmpdir(), null, "supervised");
  return async (plan: Plan, decision: AgentDecision = "deny", breakLog = (_dir: string, _packet: unknown) => false) => {
    const events: NormalizedTurnEvent[] = [];
    const approvals: ApprovalPromptRequest[] = [];
    const result = await transport.runTurn({
      sessionId: "s1",
      turnId: "t1",
      prompt: JSON.stringify(plan),
      model: null,
      permissionMode: "supervised",
      onEvent: e => events.push(e),
      onWire: (dir, packet) => {
        if (breakLog(dir, packet)) throw Error("ENOSPC: no space left on device");
        JSON.stringify(packet);
      },
      requestApproval: async request => {
        approvals.push(request);
        return decision;
      },
    });
    return { result, events, approvals };
  };
}

const message = (fields: object) => JSON.stringify({ jsonrpc: "2.0", ...fields });
const update = (fields: object) => message({ method: "session/update", params: { update: fields } });
const OPTIONS = ["allow_once", "allow_always", "reject_once"].map(kind => ({ kind, optionId: kind }));
const permission = (toolCall: unknown, options: unknown = OPTIONS) =>
  message({ id: "p", method: "session/request_permission", params: { toolCall, options } });
const codexApproval = (params: unknown) =>
  message({ id: "p", method: "item/commandExecution/requestApproval", params });

test("a text field is read from any JSON value", () => {
  for (const value of ["text", "", 0, 1.5, -32000, true, null, undefined, {}, { a: 1 }, ["ls", "-l"], [null], []]) {
    assert.equal(textOf(value), String(value));
  }
  assert.equal(textOf(BAD), SHOWN);
  assert.equal(textOf({ toString: null, valueOf: "x" }), SHOWN);
  assert.equal(textOf([BAD]), "[object Array]");
  assert.equal(textOf(JSON.parse(DEEP)), "[object Array]");
});

test("ACP: after a field of a wrong type the turn goes on", async t => {
  const run = await startTransport(t, "acp");
  const lines = [
    update({ sessionUpdate: "tool_call", toolCallId: "c1", title: BAD }),
    update({ sessionUpdate: "tool_call", toolCallId: BAD, title: [BAD] }),
    update({ sessionUpdate: "tool_call", toolCallId: "c3", name: BAD }),
    update({ sessionUpdate: "tool_call_update", toolCallId: BAD, status: BAD }),
    update({ sessionUpdate: "agent_message_chunk", content: { text: BAD } }),
    message({ id: BAD, result: {} }),
    message({ id: "m", method: BAD }),
  ];
  const { result, events } = await run({ lines, answers: 1 });
  const answer = `["m",{"code":-32601,"message":"Client does not support method ${SHOWN}"}]`;
  assert.deepEqual(result, { outcome: "completed", text: ".".repeat(lines.length) + answer });
  const calls = events.flatMap(e => (e.type === "tool.call" ? [[e.toolCallId, e.name]] : []));
  assert.deepEqual(calls, [
    ["c1", SHOWN],
    [SHOWN, "[object Array]"],
    ["c3", SHOWN],
  ]);
  const results = events.flatMap(e => (e.type === "tool.result" ? [[e.toolCallId, e.status]] : []));
  assert.deepEqual(results, [[SHOWN, SHOWN]]);
});

test("Codex: after a field of a wrong type the turn goes on", async t => {
  const run = await startTransport(t, "codex");
  const lines = [
    message({ method: "item/started", params: { item: { type: "commandExecution", id: BAD, command: BAD } } }),
    message({ method: "item/completed", params: { item: { type: BAD, id: BAD, status: BAD } } }),
    message({ method: "turn/diff/updated", params: { diff: "+a", files: ["a.py", BAD] } }),
    message({ method: "error", params: { error: { message: BAD, code: BAD } } }),
    message({ id: BAD, result: {} }),
    message({ id: "m", method: BAD }),
    message({ method: "item/agentMessage/delta", params: { delta: BAD } }),
  ];
  const { result, events } = await run({ lines, answers: 1 });
  const answer = `["m",{"code":-32601,"message":"Client does not support ${SHOWN}"}]`;
  assert.equal(result.outcome, "completed");
  assert.equal(result.text, "......" + SHOWN + "." + answer);
  const call = events.find(e => e.type === "tool.call");
  assert.ok(call?.type === "tool.call");
  assert.deepEqual([call.toolCallId, call.name], [SHOWN, SHOWN]);
  const diff = events.find(e => e.type === "diff.updated");
  assert.ok(diff?.type === "diff.updated");
  assert.deepEqual(diff.files, ["a.py", SHOWN]);
});

test("stream-json: a text of a wrong type is shown as any other object, and an unreadable packet fails the turn", async t => {
  const say = (text: unknown) => JSON.stringify({ type: "assistant", message: { content: [{ text }] } });
  const run = async (lines: string[]) => {
    const script = writeScript(tempDir(t), `process.stdout.write(${JSON.stringify(lines.join("\n") + "\n")});`);
    const transport = new StreamJsonTransport(script, [], process.env);
    await transport.start(os.tmpdir(), null, "supervised");
    const { outcome, text, error } = await transport.runTurn({
      sessionId: "s1",
      turnId: "t1",
      prompt: "go",
      model: null,
      permissionMode: "supervised",
      onEvent: () => {},
      onWire: (_dir, packet) => void JSON.stringify(packet),
      requestApproval: async () => "deny",
    });
    return { outcome, text, error };
  };
  assert.deepEqual(await run([say(BAD), say("after")]), {
    outcome: "completed",
    text: SHOWN + "after",
    error: undefined,
  });
  const unreadable = await run([`{"type":"assistant","message":{"content":[{"text":${DEEP}}]}}`, say("after")]);
  assert.deepEqual([unreadable.outcome, unreadable.text], ["failed", "after"]);
  assert.match(unreadable.error!, NOT_HANDLED);
});

for (const kind of ["acp", "codex"] as const) {
  test(`${kind}: a message that cannot be handled is answered, the rest of the turn is read, and the turn fails`, async t => {
    const run = await startTransport(t, kind);
    const lines = [
      `{"method":"x","params":${DEEP}}`,
      `{"id":"p","method":"session/request_permission","params":{"toolCall":{"title":"x","kind":"read"},"options":${DEEP}}}`,
      `{"id":"q","method":"item/commandExecution/requestApproval","params":{"command":"ls","x":${DEEP}}}`,
      // Without a readable ID the answer has none, as JSON-RPC says.
      `{"id":${DEEP},"method":"x"}`,
    ];
    const { result, approvals } = await run({ lines, answers: 3 }, "allow-once");
    const refusal = '{"code":-32603,"message":"Client could not handle the request"}';
    assert.equal(result.outcome, "failed");
    assert.match(result.error!, NOT_HANDLED);
    assert.equal(result.text, `....["p",${refusal}]["q",${refusal}][null,${refusal}]`);
    assert.deepEqual(approvals, []);
    // The next turn is as good as any.
    assert.equal((await run({ lines: [] })).result.outcome, "completed");
  });

  test(`${kind}: a turn whose last message cannot be handled ends, and does not wait for ever`, async t => {
    const run = await startTransport(t, kind);
    // The request IDs of the transport count up: initialize, session/new or thread/start, and the prompt.
    const last = kind === "acp" ? `{"id":3,"result":${DEEP}}` : `{"method":"turn/completed","params":${DEEP}}`;
    const { result } = await run({ lines: [last], end: false });
    assert.equal(result.outcome, "failed");
    assert.match(result.error!, NOT_HANDLED);
  });

  test(`${kind}: the agent gets a refusal when the answer to its request cannot be logged`, async t => {
    const run = await startTransport(t, kind);
    const request = kind === "acp" ? permission({ title: "Look" }) : codexApproval({ command: "ls" });
    const { result } = await run(
      { lines: [request], answers: 1 },
      "allow-once",
      (dir, packet) => dir === "out" && (packet as { id?: unknown }).id === "p",
    );
    const refusal = kind === "acp" ? '{"outcome":{"outcome":"cancelled"}}' : '{"decision":"decline"}';
    assert.deepEqual([result.outcome, result.text], ["failed", `.["p",${refusal}]`]);
    assert.match(result.error!, /ENOSPC/);
  });
}

/** A manager with this agent as ACP and as Codex. Without the Plan Gate nothing but the request itself can hold it. */
function setupManager(t: TestContext) {
  const base = tempDir(t, async () => {
    await manager.closeAll();
    project.close();
  });
  const codex = BUILTIN_HARNESS_PROFILES.find(p => p.id === "codex")!;
  const own = { executable: process.execPath, arguments: [writeScript(base)], envRefs: [] };
  const profiles: HarnessProfile[] = [
    { ...codex, ...own, id: "acp:odd", transport: "acp" },
    { ...codex, ...own },
  ];
  const store = { get: (id: string) => profiles.find(p => p.id === id), list: () => profiles };
  const project = new Project(path.join(base, "proj"));
  const manager = new HarnessManager(
    project,
    store as unknown as ProfileStore,
    { homeDir: base },
    {
      getPolicy: () => ({ ...defaultHostConfig(), maxPermissionCeiling: "full", requirePlanGateForMutating: false }),
    },
  );
  const session = async (profileId: string, permissionMode: PermissionMode) =>
    (await manager.startSession({ profileId, permissionMode, allowUnverifiedAuth: true })).sessionId;
  /** Whether the user is asked for this request, who then gives `answer`, and the reason if the host decided. */
  const ask = async (sessionId: string, line: string, answer: "allow-session" | "deny" = "deny") => {
    const asked = new Promise<string>(resolve => {
      const off = manager.onEvent(ev => {
        if (ev.type !== "approval.requested") return;
        off();
        // The host decides right after this event, if it does.
        setImmediate(resolve, ev.approvalId);
      });
    });
    const turn = manager.sendTurn({
      sessionId,
      prompt: JSON.stringify({ lines: [line], answers: 1 }),
      awaitCompletion: true,
    });
    const approvalId = await asked;
    const { decision, reason, summary, toolKind } = manager.listApprovals().find(a => a.approvalId === approvalId)!;
    if (!decision) manager.decideApproval({ approvalId, decision: answer });
    const { outcome } = (await turn) as { outcome: string };
    assert.equal(outcome, "completed", line);
    return { held: !decision, reason, summary, toolKind };
  };
  return { manager, project, session, ask };
}

const ACP_LOOK = permission({ toolCallId: "c", title: "Look", kind: "read" });
const CODEX_LOOK = codexApproval({ command: "ls", reason: null });

for (const mode of ["full", "supervised"] as const) {
  test(`a malformed permission request waits for the user in ${mode} mode, where a good one passes`, async t => {
    const { session, ask } = setupManager(t);
    const rows: Array<[profileId: string, good: string, malformed: Array<[line: string, summary: string]>]> = [
      [
        "acp:odd",
        ACP_LOOK,
        [
          [permission({ title: BAD, kind: "read" }), SHOWN],
          [permission({ title: ["rm -rf results"], kind: "read" }), "rm -rf results"],
          [permission({ title: 7, kind: "read" }), "7"],
          [permission({ title: "Look", kind: BAD }), "Look"],
          // The title of the tool call cannot be found by such an ID.
          [permission({ toolCallId: BAD, kind: "read" }), "Agent requested tool permission"],
          [permission(null), "Agent requested tool permission"],
          [permission({ title: "Look", kind: "read" }, BAD), "Look"],
          [message({ id: "p", method: "session/request_permission" }), "Agent requested tool permission"],
        ],
      ],
      [
        "codex",
        CODEX_LOOK,
        [
          [codexApproval({ command: BAD }), SHOWN],
          [codexApproval({ command: ["rm", "-rf"] }), "rm,-rf"],
          [codexApproval({ command: "ls", reason: BAD }), "ls"],
          [codexApproval(null), "commandExecution"],
        ],
      ],
    ];
    for (const [profileId, good, malformed] of rows) {
      const id = await session(profileId, mode);
      // From here on the user has allowed everything for the session.
      if (mode === "supervised") assert.equal((await ask(id, good, "allow-session")).held, true);
      const reason = mode === "full" ? "Session mode is full" : "Session-wide approval active";
      assert.equal((await ask(id, good)).reason, reason);
      for (const [line, summary] of malformed) {
        const kind = profileId === "codex" ? "execute" : undefined;
        assert.deepEqual(await ask(id, line), { held: true, reason: undefined, summary, toolKind: kind }, line);
      }
      assert.equal((await ask(id, good)).reason, reason);
    }
  });
}

test("Codex: only a well-formed request for the same place is answered from the permissions allowed for the session", async t => {
  const { session, ask } = setupManager(t);
  const id = await session("codex", "supervised");
  const wish = (fields: object) =>
    message({
      id: "p",
      method: "item/permissions/requestApproval",
      params: { environmentId: "local", reason: "Look", permissions: { network: { enabled: true } }, ...fields },
    });
  // Nobody knows which place this one means, so it is not remembered for any.
  assert.equal((await ask(id, wish({ environmentId: 7 }), "allow-session")).held, true);
  assert.equal((await ask(id, wish({ environmentId: null }))).held, true);
  assert.equal((await ask(id, wish({}), "allow-session")).held, true);
  assert.equal((await ask(id, wish({ reason: null }))).held, false);
  for (const fields of [{ reason: BAD }, { command: 7 }, { environmentId: ["local"] }]) {
    assert.equal((await ask(id, wish(fields))).held, true, JSON.stringify(fields));
  }
  // Codex keeps permissions apart by environment: the same path elsewhere is another file.
  for (const environmentId of ["remote", null, undefined, ""]) {
    assert.equal((await ask(id, wish({ environmentId }))).held, true, String(environmentId));
  }
  assert.equal((await ask(id, wish({ environmentId: "remote" }), "allow-session")).held, true);
  for (const environmentId of ["remote", "local"]) {
    assert.equal((await ask(id, wish({ environmentId }))).held, false, environmentId);
  }
});

test("Codex: Allow for the session on a command holds for its environment only", async t => {
  const { session, ask } = setupManager(t);
  const id = await session("codex", "supervised");
  const run = (environmentId?: unknown, more = {}) => codexApproval({ command: "ls", environmentId, ...more });
  const change = (params: object = {}) =>
    message({ id: "p", method: "item/fileChange/requestApproval", params: { reason: "Correct", ...params } });
  const names: Array<[name: string, line: string]> = [
    ["local", run("local")],
    ["remote", run("gpu-box")],
    ["another remote", run("gpu-box-2")],
    ["other case", run("Local")],
    ["other end", run("local ")],
    ["null", run(null)],
    ["none", run()],
    ["empty", run("")],
    ["file change", change()],
    ["remote file change", change({ environmentId: "gpu-box" })],
  ];
  const held = async () => {
    const waiting: string[] = [];
    for (const [name, line] of names) if ((await ask(id, line)).held) waiting.push(name);
    return waiting;
  };
  const all = names.map(([name]) => name);
  const without = (...free: string[]) => all.filter(name => !free.includes(name));
  assert.deepEqual(await held(), all);
  // Nobody knows which place this one means, so it is not remembered for any.
  assert.equal((await ask(id, run(7), "allow-session")).held, true);
  assert.deepEqual(await held(), all);
  assert.equal((await ask(id, run("local"), "allow-session")).held, true);
  assert.deepEqual(await held(), without("local"));
  // A command without a readable name is allowed for its like only. The card has said so: "Environment unknown".
  assert.equal((await ask(id, run(null), "allow-session")).held, true);
  assert.deepEqual(await held(), without("local", "null", "none", "empty"));
  for (const odd of [run(7), run(["local"]), run("local", { reason: BAD })]) {
    assert.equal((await ask(id, odd)).held, true, odd);
  }
  // Codex does not say where it changes a file, so that is neither local nor remote.
  assert.equal((await ask(id, change(), "allow-session")).held, true);
  assert.deepEqual(await held(), ["remote", "another remote", "other case", "other end", "remote file change"]);
  assert.equal((await ask(id, run("gpu-box"), "allow-session")).held, true);
  assert.deepEqual(await held(), ["another remote", "other case", "other end"]);
  // It was for that session.
  assert.equal((await ask(await session("codex", "supervised"), run("local"))).held, true);
});

test("Codex: the environment of a command or of permissions goes into the event, the journal, the list and Needs You", async t => {
  const { manager, project, session, ask } = setupManager(t);
  const id = await session("codex", "supervised");
  const seen: unknown[] = [];
  manager.onEvent(ev => {
    if (ev.type !== "approval.requested") return;
    const inbox = project.pendingInboxItems().find(i => i.targetObjectId === ev.approvalId)!;
    seen.push([ev.environment, inbox.payload.environment]);
  });
  const long = "gpu-box \u202Elacol";
  const rows: Array<[sent: unknown, kept: string | null]> = [
    ["local", "local"],
    ["gpu-box", "gpu-box"],
    // As it is: only the window makes it readable.
    [long, long],
    ["Local", "Local"],
    // No name that could be read, so it is not certain which environment it is.
    [null, null],
    [undefined, null],
    ["", null],
    [7, null],
    [["local"], null],
  ];
  const permissions = { network: { enabled: true } };
  for (const [environmentId] of rows) {
    const params = { environmentId, reason: "Look", permissions };
    await ask(id, message({ id: "p", method: "item/permissions/requestApproval", params }));
  }
  for (const [environmentId] of rows) await ask(id, codexApproval({ command: "ls", environmentId }));
  const kept = [...rows, ...rows].map(([, name]) => name);
  assert.deepEqual(
    seen,
    kept.map(name => [name, name]),
  );
  const list = () => manager.listApprovals().map(a => a.environment);
  assert.deepEqual(list(), kept);
  // Codex names none for a file change, so nothing is said about it. If it ever does, it is not lost.
  const change = (params: object) => message({ id: "p", method: "item/fileChange/requestApproval", params });
  await ask(id, change({ reason: "Correct" }));
  assert.equal("environment" in manager.listApprovals().at(-1)!, false);
  await ask(id, change({ reason: "Correct", environmentId: "gpu-box" }));
  assert.equal(manager.listApprovals().at(-1)!.environment, "gpu-box");
});

test("a malformed message of an agent does not end the daemon", async t => {
  const base = tempDir(t, async () => {
    client?.close();
    daemon.kill();
    await exited;
  });
  const hostDir = path.join(base, "host");
  const entry = fileURLToPath(new URL("../apps/server/src/daemon.ts", import.meta.url));
  const daemon = spawn(process.execPath, [entry, hostDir], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  daemon.stderr.on("data", chunk => (stderr += chunk));
  const exited = once(daemon, "exit");
  let client: HostClient | undefined;
  for (let i = 0; !client && i < 1200; i++) {
    try {
      ({ client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" }));
    } catch {
      await pause(25);
    }
  }
  assert.ok(client, "the daemon answers");
  const profile: CustomAcpProfileInput = {
    id: "acp:odd",
    name: "Odd",
    transport: "acp",
    executable: process.execPath,
    arguments: [writeScript(base)],
    envRefs: [],
    tier: "experimental",
  };
  await client.request("harness.profile.register", { profile });
  const { projectId } = await client.request<{ projectId: string }>("host.projects.open", {
    root: path.join(base, "proj"),
  });
  const start = { profileId: profile.id, allowUnverifiedAuth: true };
  const { sessionId } = await client.request<{ sessionId: string }>("harness.session.start", start, { projectId });
  const turn = async (lines: string[]) => {
    const input = { sessionId, prompt: JSON.stringify({ lines }), awaitCompletion: true };
    const { outcome, text, error } = await client!.request<{ outcome: string; text: string; error?: string }>(
      "harness.turn.send",
      input,
      { projectId },
    );
    return { outcome, text, error };
  };
  assert.deepEqual(await turn([update({ sessionUpdate: "tool_call", toolCallId: "c1", title: BAD })]), {
    outcome: "completed",
    text: ".",
    error: undefined,
  });
  const deep = await turn([`{"method":"session/update","params":${DEEP}}`]);
  assert.deepEqual([deep.outcome, deep.text], ["failed", "."]);
  assert.match(deep.error!, NOT_HANDLED);
  assert.equal((await turn([])).outcome, "completed");
  assert.equal(daemon.exitCode, null, stderr);
});

test("a model with a field of a wrong type does not hide the other models", async t => {
  const profile = { id: "acp:odd", name: "Odd" } as HarnessProfile;
  const { models } = parseAcpSessionModels(profile, {
    configOptions: [{ id: BAD, category: BAD, options: [] }],
    models: { availableModels: [{ modelId: "m1", name: BAD, reasoningEfforts: [BAD] }, { modelId: "m2" }] },
  });
  assert.deepEqual(
    models.map(m => [m.id, m.label, m.reasoningEfforts]),
    [
      ["", "Odd Default", undefined],
      ["m1", SHOWN, [SHOWN]],
      ["m2", "m2", undefined],
    ],
  );

  const home = tempDir(t);
  const list = { data: [{ id: "m1", displayName: BAD }, { id: "m2" }] };
  const script = writeScript(
    home,
    `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  const result = method === "model/list" ? ${JSON.stringify(list)} : {};
  if (id) process.stdout.write(JSON.stringify({ id, result }) + "\\n");
});`,
  );
  const codex = { ...BUILTIN_HARNESS_PROFILES.find(p => p.id === "codex")!, executable: script, searchSubdirs: [] };
  delete codex.nativeBinary;
  delete codex.fallbackExecutable;
  const found = await discoverHarnessModels(codex, { env: process.env, homeDir: home }, home);
  assert.deepEqual([found.status, found.models.map(m => m.label)], ["live", ["Codex Default", SHOWN, "m2"]]);
});
