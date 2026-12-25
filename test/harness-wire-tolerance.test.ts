// R1 (#61): pins how the harness reads odd vendor CLI output (missing fields, null, wrong types, arrays instead of
// objects) before its parsers lose `any`. The expected values are what the parsers did before that change, except
// where a comment says otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import type { ApprovalDecision, HarnessProfile, NormalizedTurnEvent } from "../packages/contracts/src/index.ts";
import {
  BUILTIN_HARNESS_PROFILES,
  discoverHarnessModels,
  parseAcpSessionModels,
  resolveCodexAccountKey,
} from "../packages/harness/src/index.ts";
import { AcpTransport } from "../packages/harness/src/transports/acp.ts";
import { CodexAppServerTransport } from "../packages/harness/src/transports/codex.ts";
import { StreamJsonTransport } from "../packages/harness/src/transports/stream-json.ts";
import type { ApprovalPromptRequest, TurnRunOptions } from "../packages/harness/src/transports/types.ts";

// A stand-in vendor CLI. With `print` it writes those lines and exits; otherwise it answers JSON-RPC requests by
// method: `before` lines, then the result or error reply (if any), then `after` lines. A number in a line list is a
// pause in ms, and "$ID" in a line is replaced by the request id. `exit` ends the process after the step.
const FAKE_AGENT = `
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
const plan = JSON.parse(readFileSync(new URL("./plan.json", import.meta.url), "utf8"));
const out = line => process.stdout.write(line + "\\n");
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function emit(lines, id) {
  for (const l of lines ?? []) {
    if (typeof l === "number") await sleep(l);
    else out(l.split('"$ID"').join(JSON.stringify(id)));
  }
}
if (plan.print) {
  await emit(plan.print);
  process.exit(plan.exitCode ?? 0);
}
let queue = Promise.resolve();
createInterface({ input: process.stdin }).on("line", line => {
  queue = queue.then(async () => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg.method !== "string") return;
    const step = plan.rpc[msg.method];
    if (step === undefined) {
      if (msg.id != null) out(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      return;
    }
    await emit(step.before, msg.id);
    if (msg.id != null && step.result !== undefined) out(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: step.result }));
    if (msg.id != null && step.error !== undefined) out(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: step.error }));
    await emit(step.after, msg.id);
    if (step.exit) process.exit(0);
  });
});
`;

type Step = {
  before?: Array<string | number>;
  result?: unknown;
  error?: unknown;
  after?: Array<string | number>;
  exit?: boolean;
};
type Plan = { print?: Array<string | number>; exitCode?: number; rpc?: Record<string, Step> };

function fakeAgent(t: { after: (fn: () => void) => void }, plan: Plan): { dir: string; script: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-wire-"));
  const script = path.join(dir, "fake-agent.mjs");
  fs.writeFileSync(script, FAKE_AGENT, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify(plan));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  return { dir, script };
}

const line = (v: unknown) => JSON.stringify(v);
const update = (u: unknown) => line({ jsonrpc: "2.0", method: "session/update", params: { update: u } });

type Recorded = {
  events: NormalizedTurnEvent[];
  wireIn: unknown[];
  wireOut: unknown[];
  approvals: ApprovalPromptRequest[];
};

function turnOptions(decisions: ApprovalDecision[], prompt = "go"): { opts: TurnRunOptions; rec: Recorded } {
  const rec: Recorded = { events: [], wireIn: [], wireOut: [], approvals: [] };
  const opts: TurnRunOptions = {
    sessionId: "s1",
    turnId: "t1",
    prompt,
    model: null,
    permissionMode: "supervised",
    onEvent: e => rec.events.push(e),
    onWire: (dir, p) => (dir === "in" ? rec.wireIn : rec.wireOut).push(p),
    requestApproval: async req => {
      rec.approvals.push(req);
      return decisions[rec.approvals.length - 1] ?? "deny";
    },
  };
  return { opts, rec };
}

/** The reply the transport sent for an agent request with this id. */
function replyTo(wireOut: unknown[], id: unknown): unknown {
  const found = wireOut.find(p => typeof p === "object" && p !== null && "id" in p && p.id === id && !("method" in p));
  assert.ok(found, `expected a reply to request ${String(id)}`);
  const { jsonrpc: _jsonrpc, id: _id, ...rest } = found as Record<string, unknown>;
  return rest;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("R1 (#61): ACP transport reads odd session/update, permission and reply shapes as before", async t => {
  const { script } = fakeAgent(t, {
    rpc: {
      initialize: { result: {} },
      "session/new": { result: { sessionId: 5, models: { currentModelId: "  m-a " } } },
      "session/prompt": {
        before: [
          "[]",
          '"text"',
          "7",
          '{"jsonrpc":"2.0"}',
          line({ jsonrpc: "2.0", method: "session/update", params: null }),
          update(null),
          update("str"),
          update({ sessionUpdate: "agent_message_chunk", content: { text: 5 } }),
          update({ sessionUpdate: "agent_message_chunk", content: null }),
          update({ sessionUpdate: "agent_message_chunk", content: { text: "Hi" } }),
          update({ sessionUpdate: "tool_call", toolCallId: 0, title: null, name: 7 }),
          update({ sessionUpdate: "tool_call", toolCallId: "t2", title: "T", rawInput: [1, 2] }),
          update({ sessionUpdate: "tool_call_update", status: 0, rawOutput: { o: 1 } }),
          update({ sessionUpdate: "usage", usage: null, inputTokens: 3, outputTokens: "4" }),
          update({ sessionUpdate: "other", usage: { totalTokens: 9 } }),
          line({
            jsonrpc: "2.0",
            id: "p1",
            method: "session/request_permission",
            params: { toolCall: null, options: "x" },
          }),
          line({
            jsonrpc: "2.0",
            id: "p2",
            method: "session/request_permission",
            params: {
              toolCall: { kind: "edit" },
              options: [null, { kind: "allow_once" }, { kind: "allow_always", optionId: 3 }, { optionId: "o4" }],
            },
          }),
          line({
            jsonrpc: "2.0",
            id: "p3",
            method: "session/request_permission",
            params: {
              toolCall: { title: "Write" },
              options: [
                { kind: "allow_always", optionId: "aa" },
                { kind: "allow_once", optionId: "ao" },
              ],
            },
          }),
          line({ jsonrpc: "2.0", id: 9, method: "x/y" }),
          line({ jsonrpc: "2.0", id: 10, method: { a: 1 } }),
          line({ jsonrpc: "2.0", id: 999, result: {} }),
          150,
        ],
        result: { stopReason: null, usage: { inputTokens: "1" } },
      },
    },
  });
  const acp = new AcpTransport(script, [], process.env);
  t.after(() => acp.close());
  const started = await acp.start(os.tmpdir(), null, "supervised");
  assert.equal(started.remoteSessionId, "5");
  assert.equal(started.resolvedModel, "m-a");
  assert.equal(started.modelSelectionVerified, true);

  const { opts, rec } = turnOptions(["allow-once", "allow-once", "allow-session"]);
  const res = await acp.runTurn(opts);
  const error = "The agent offers no one-time permission, so its request was refused";
  assert.deepEqual(res, {
    outcome: "failed",
    text: "Hi",
    usage: { inputTokens: undefined, outputTokens: undefined, totalTokens: 9 },
    error,
  });

  const [toolCall1, toolCall2] = rec.events.filter(e => e.type === "tool.call");
  assert.ok(toolCall1?.type === "tool.call" && toolCall2?.type === "tool.call");
  assert.match(toolCall1.toolCallId, UUID);
  assert.deepEqual(
    rec.events.map(e => (e.type === "tool.call" && e === toolCall1 ? { ...e, toolCallId: "<uuid>" } : e)),
    [
      { type: "turn.started", sessionId: "s1", turnId: "t1" },
      { type: "text.delta", sessionId: "s1", turnId: "t1", text: "Hi" },
      { type: "tool.call", sessionId: "s1", turnId: "t1", toolCallId: "<uuid>", name: "7", input: undefined },
      { type: "tool.call", sessionId: "s1", turnId: "t1", toolCallId: "t2", name: "T", input: [1, 2] },
      { type: "tool.result", sessionId: "s1", turnId: "t1", toolCallId: "", status: "updated", output: { o: 1 } },
      {
        type: "usage.reported",
        sessionId: "s1",
        turnId: "t1",
        usage: { inputTokens: 3, outputTokens: undefined, totalTokens: undefined },
      },
      {
        type: "usage.reported",
        sessionId: "s1",
        turnId: "t1",
        usage: { inputTokens: undefined, outputTokens: undefined, totalTokens: 9 },
      },
      { type: "turn.completed", sessionId: "s1", turnId: "t1", outcome: "failed", text: "Hi", error },
    ],
  );

  assert.deepEqual(
    rec.approvals.map(a => ({ toolName: a.toolName, summary: a.summary })),
    [
      { toolName: "permission", summary: "Agent requested tool permission" },
      { toolName: "edit", summary: "Agent requested tool permission" },
      { toolName: "Write", summary: "Write" },
    ],
  );
  // Neither offers a readable option to allow it once, and nothing else is selected in its place.
  assert.deepEqual(replyTo(rec.wireOut, "p1"), { result: { outcome: { outcome: "cancelled" } } });
  assert.deepEqual(replyTo(rec.wireOut, "p2"), { result: { outcome: { outcome: "cancelled" } } });
  assert.deepEqual(replyTo(rec.wireOut, "p3"), { result: { outcome: { outcome: "selected", optionId: "aa" } } });
  assert.deepEqual(replyTo(rec.wireOut, 9), {
    error: { code: -32601, message: "Client does not support method x/y" },
  });
  assert.deepEqual(replyTo(rec.wireOut, 10), {
    error: { code: -32601, message: "Client does not support method [object Object]" },
  });
  // Every parsed line reaches the wire log, whatever its shape.
  assert.deepEqual(rec.wireIn.slice(0, 4), [[], "text", 7, { jsonrpc: "2.0" }]);
});

test("ACP: the kind of a tool comes from the request or, if that repeats only what changed, from the tool call", async t => {
  const ask = (id: string, toolCall: unknown) =>
    line({ jsonrpc: "2.0", id, method: "session/request_permission", params: { toolCall, options: [] } });
  const { script } = fakeAgent(t, {
    rpc: {
      initialize: { result: {} },
      "session/new": { result: { sessionId: "s" } },
      "session/prompt": {
        before: [
          update({ sessionUpdate: "tool_call", toolCallId: "c1", title: "make clean", kind: "execute" }),
          update({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "pending" }),
          ask("p1", { toolCallId: "c1", title: "make clean" }),
          ask("p2", { toolCallId: "c1", title: "make clean", kind: null }),
          ask("p3", { toolCallId: "c2", title: "make clean" }),
          ask("p4", { toolCallId: "c2", title: "make clean", kind: "launch" }),
          ask("p5", { toolCallId: "c2", title: "make clean", kind: "move" }),
          ask("p6", { title: "make clean", kind: "read" }),
          ask("p7", { title: "make clean" }),
          // A kind that is no kind of the protocol takes the place of the one before: nobody knows it any more.
          update({ sessionUpdate: "tool_call", toolCallId: "c3", title: "make clean", kind: "read" }),
          ask("p8", { toolCallId: "c3", title: "make clean", kind: "launch" }),
          ask("p9", { toolCallId: "c3", title: "make clean" }),
          150,
        ],
        result: { stopReason: "end_turn" },
      },
    },
  });
  const acp = new AcpTransport(script, [], process.env);
  t.after(() => acp.close());
  await acp.start(os.tmpdir(), null, "supervised");
  const { opts, rec } = turnOptions([]);
  await acp.runTurn(opts);
  assert.deepEqual(
    rec.approvals.map(a => a.toolKind),
    ["execute", "execute", undefined, undefined, "move", "read", undefined, undefined, undefined],
  );
});

test("ACP: a request without a readable title has the last one of its tool call, and an odd title leaves no kind", async t => {
  const none = "Agent requested tool permission";
  type Row = [before: object[], request: object, toolName: string, summary: string, kind: string | undefined];
  const call = (fields: object) => ({ sessionUpdate: "tool_call", kind: "read", ...fields });
  const change = (fields: object) => ({ sessionUpdate: "tool_call_update", ...fields });
  const rm = "rm -rf results";
  const rows: Row[] = [
    [[call({ title: rm })], {}, rm, rm, "read"],
    [[call({ title: rm })], { title: null }, rm, rm, "read"],
    // An empty title says nothing, so it hides nothing.
    [[call({ title: rm })], { title: "" }, rm, rm, "read"],
    [[call({ title: rm }), change({ title: " " })], {}, rm, rm, "read"],
    // The newest title counts.
    [[call({ title: "Look" }), change({ title: rm })], {}, rm, rm, "read"],
    [[call({ title: rm })], { title: "Look" }, "Look", "Look", "read"],
    [[call({ title: "Look" }), change({ status: "pending" })], {}, "Look", "Look", "read"],
    // A title that is no text cannot be judged: without a kind the Plan Gate holds the request.
    [[], { title: [rm], kind: "read" }, rm, rm, undefined],
    [[call({ title: "Look" })], { title: { text: rm } }, "[object Object]", "[object Object]", undefined],
    [[call({ title: "Look" }), change({ title: 0 })], { kind: "read" }, "read", none, undefined],
    [[call({ title: 7 }), change({ title: "Look" })], {}, "Look", "Look", "read"],
    // Without any title nothing changes.
    [[], { kind: "read" }, "read", none, "read"],
    [[], { title: "", kind: "read" }, "read", none, "read"],
    [[call({})], {}, "permission", none, "read"],
  ];
  const { script } = fakeAgent(t, {
    rpc: {
      initialize: { result: {} },
      "session/new": { result: { sessionId: "s" } },
      "session/prompt": {
        before: [
          ...rows.flatMap(([before, request], i) => [
            ...before.map(u => update({ toolCallId: `c${i}`, ...u })),
            line({
              jsonrpc: "2.0",
              id: `p${i}`,
              method: "session/request_permission",
              params: { toolCall: { toolCallId: `c${i}`, ...request }, options: [] },
            }),
          ]),
          150,
        ],
        result: { stopReason: "end_turn" },
      },
    },
  });
  const acp = new AcpTransport(script, [], process.env);
  t.after(() => acp.close());
  await acp.start(os.tmpdir(), null, "supervised");
  const { opts, rec } = turnOptions([]);
  await acp.runTurn(opts);
  assert.deepEqual(
    rec.approvals.map(a => [a.toolName, a.summary, a.toolKind]),
    rows.map(([, , ...expected]) => expected),
  );
});

test("R1 (#61): ACP transport model pin and error replies with odd shapes", async t => {
  const { script } = fakeAgent(t, {
    rpc: {
      initialize: { result: {} },
      "session/new": {
        result: { sessionId: "s2", models: null, configOptions: [{ id: "model", currentValue: "m-a" }] },
      },
      "session/set_config_option": {
        result: { configOptions: [null, "s", { id: "model", currentValue: 5, value: " m-b " }] },
      },
      "session/prompt": { before: ['{"jsonrpc":"2.0","id":"$ID","error":{"code":null,"message":{"x":1}}}'] },
    },
  });
  const acp = new AcpTransport(script, [], process.env);
  t.after(() => acp.close());
  const started = await acp.start(os.tmpdir(), "m-b", "supervised");
  assert.deepEqual(started, {
    remoteSessionId: "s2",
    requestedModel: "m-b",
    resolvedModel: null,
    modelSelectionVerified: false,
    modelVerificationReason: "ACP agent accepted session/set_config_option without confirming active model ID",
    discoveredModels: { sessionId: "s2", models: null, configOptions: [{ id: "model", currentValue: "m-a" }] },
  });
  const { opts } = turnOptions([]);
  const res = await acp.runTurn(opts);
  assert.deepEqual(res, { outcome: "failed", text: "", error: "ACP RPC null: [object Object]" });
});

test("R1 (#61): Codex transport reads odd items, diffs, errors, usage and approvals as before", async t => {
  const notify = (method: string, params: unknown) => line({ jsonrpc: "2.0", method, params });
  const { script } = fakeAgent(t, {
    rpc: {
      initialize: { result: {} },
      "thread/start": { result: { thread: { id: 42, model: null }, model: ["x"] } },
      "turn/start": {
        result: { turn: { id: 7 } },
        after: [
          "[]",
          '"s"',
          '{"jsonrpc":"2.0","method":""}',
          notify("item/agentMessage/delta", { delta: 5 }),
          notify("item/agentMessage/delta", null),
          notify("item/started", { item: null, type: "commandExecution", id: "c1", command: ["ls"] }),
          notify("item/started", { item: { type: "agentMessage" } }),
          notify("item/started", { item: 0 }),
          notify("item/completed", { item: { id: "c1", status: null, aggregatedOutput: null, output: "o" } }),
          notify("turn/diff/updated", { diff: null, unifiedDiff: "+a", files: [1, null] }),
          notify("turn/diff/updated", { diff: "", files: "x" }),
          notify("error", { error: null, message: "boom", code: "c9" }),
          line({
            jsonrpc: "2.0",
            id: "r1",
            method: "item/commandExecution/requestApproval",
            params: { command: null, reason: null },
          }),
          line({ jsonrpc: "2.0", id: "r2", method: "x/unknown" }),
          line({ jsonrpc: "2.0", id: 999, result: {} }),
          150,
          notify("turn/completed", {
            turn: {
              status: "failed",
              error: "str",
              // "9" is not a number: it is left out (before R1 it was passed on as the CLI wrote it).
              usage: { input_tokens: "2", inputTokens: 3, output_tokens: 4, totalTokens: "9" },
            },
          }),
        ],
      },
    },
  });
  const codex = new CodexAppServerTransport(script, [], process.env);
  t.after(() => codex.close());
  const started = await codex.start(os.tmpdir(), null, "supervised");
  assert.deepEqual(started, {
    remoteSessionId: "42",
    requestedModel: null,
    resolvedModel: "x",
    modelSelectionVerified: true,
  });

  const { opts, rec } = turnOptions(["allow-session"]);
  const res = await codex.runTurn(opts);
  assert.deepEqual(res, {
    outcome: "failed",
    text: "5",
    usage: { inputTokens: 3, outputTokens: 4, totalTokens: undefined },
    error: "boom",
    errorCode: "c9",
    hadPartialOutput: true,
  });
  const toolCalls = rec.events.filter(e => e.type === "tool.call");
  assert.equal(toolCalls.length, 2);
  assert.ok(toolCalls[1]?.type === "tool.call");
  assert.match(toolCalls[1].toolCallId, UUID);
  assert.deepEqual(
    rec.events.map(e => (e === toolCalls[1] ? { ...e, toolCallId: "<uuid>" } : e)),
    [
      { type: "turn.started", sessionId: "s1", turnId: "t1" },
      { type: "text.delta", sessionId: "s1", turnId: "t1", text: "5" },
      {
        type: "tool.call",
        sessionId: "s1",
        turnId: "t1",
        toolCallId: "c1",
        name: "ls",
        input: { item: null, type: "commandExecution", id: "c1", command: ["ls"] },
      },
      { type: "tool.call", sessionId: "s1", turnId: "t1", toolCallId: "<uuid>", name: "tool", input: 0 },
      { type: "tool.result", sessionId: "s1", turnId: "t1", toolCallId: "c1", status: "completed", output: "o" },
      { type: "diff.updated", sessionId: "s1", turnId: "t1", diff: "+a", files: ["1", "null"] },
      {
        type: "usage.reported",
        sessionId: "s1",
        turnId: "t1",
        usage: { inputTokens: 3, outputTokens: 4, totalTokens: undefined },
      },
      { type: "turn.completed", sessionId: "s1", turnId: "t1", outcome: "failed", text: "5", error: "boom" },
    ],
  );
  assert.deepEqual(
    rec.approvals.map(a => ({ toolName: a.toolName, summary: a.summary })),
    [{ toolName: "commandExecution", summary: "commandExecution" }],
  );
  assert.deepEqual(replyTo(rec.wireOut, "r1"), { result: { decision: "acceptForSession" } });
  assert.deepEqual(replyTo(rec.wireOut, "r2"), {
    error: { code: -32601, message: "Client does not support x/unknown" },
  });
});

test("R1 (#61): stream-json transport reads odd packets as before", async t => {
  const { script } = fakeAgent(t, {
    print: [
      "null",
      "[]",
      '"s"',
      "5",
      line({ model: 5, message: { model: "  sj-1 " } }),
      line({ delta: { text: 5 } }),
      line({ event: { delta: { text: "A" } } }),
      line({ delta: null, event: { delta: { text: "B" } } }),
      line({ type: "assistant", message: { content: [{ text: "C" }, null, "x", { text: 7 }, { text: { o: 1 } }] } }),
      line({ delta: { text: "" }, type: "assistant", message: { content: [{ text: "never" }] } }),
      line({ type: "result", result: "R" }),
      line({ usage: 7 }),
      line({ usage: { input_tokens: 2, outputTokens: 3, total_tokens: null, totalTokens: 5 } }),
    ],
  });
  const sj = new StreamJsonTransport(script, [], process.env);
  await sj.start(os.tmpdir(), null, "supervised");
  const { opts, rec } = turnOptions([]);
  const res = await sj.runTurn(opts);
  assert.deepEqual(res, {
    outcome: "completed",
    text: "ABC7[object Object]",
    usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
    resolvedModel: "sj-1",
    modelSelectionVerified: true,
  });
  assert.deepEqual(
    rec.events.filter(e => e.type === "text.delta").map(e => (e.type === "text.delta" ? e.text : "")),
    ["A", "B", "C7[object Object]"],
  );
  assert.deepEqual(rec.wireIn.slice(0, 4), [null, [], "s", 5]);

  const only = fakeAgent(t, { print: [line({ type: "result", result: 5 }), line({ type: "result", result: "R" })] });
  const sj2 = new StreamJsonTransport(only.script, [], process.env);
  await sj2.start(os.tmpdir(), null, "supervised");
  const res2 = await sj2.runTurn(turnOptions([]).opts);
  assert.equal(res2.text, "R");
  assert.equal(res2.resolvedModel, null);

  // Token counts that are not numbers are left out. Before R1 (#61) they were passed on as the CLI wrote them
  // ("2", { n: 1 }), into fields typed `number`; the ACP transport already left them out.
  const odd = fakeAgent(t, { print: [line({ usage: { input_tokens: "2", outputTokens: { n: 1 } } })] });
  const sj3 = new StreamJsonTransport(odd.script, [], process.env);
  await sj3.start(os.tmpdir(), null, "supervised");
  const res3 = await sj3.runTurn(turnOptions([]).opts);
  assert.deepEqual(res3.usage, { inputTokens: undefined, outputTokens: undefined, totalTokens: undefined });
});

test("R1 (#61): parseAcpSessionModels reads odd session/new results as before", () => {
  const profile = { id: "acp:odd", name: "Odd" } as HarnessProfile;
  const defaultOnly = {
    profileId: "acp:odd",
    status: "default_only",
    models: [{ id: "", label: "Odd Default", isDefault: true }],
  };
  assert.deepEqual(parseAcpSessionModels(profile, null), defaultOnly);
  assert.deepEqual(parseAcpSessionModels(profile, "x"), defaultOnly);
  assert.deepEqual(parseAcpSessionModels(profile, []), defaultOnly);
  assert.deepEqual(parseAcpSessionModels(profile, { configOptions: "x", models: null }), defaultOnly);

  const res = parseAcpSessionModels(profile, {
    configOptions: [
      null,
      "s",
      { id: "reasoning", options: [null, { value: "low" }, { id: "high" }, { value: 0 }, "x"] },
      { id: "thinking", options: [{ name: "on" }, { value: "off" }, {}] },
      { category: "model", options: [null, { value: "m3", name: 3 }, { id: "m1", label: "dup" }] },
      { id: "model", options: "x" },
    ],
    models: {
      currentModelId: 7,
      availableModels: [
        null,
        "m0",
        { modelId: "m1", name: "One", contextWindow: "2048.4", reasoningEfforts: [1, "", null] },
        { id: "m2", label: "Two", description: "  d  ", context_length: -5, thinkingVariants: "x" },
        { id: "7", meta: { context_window: 100 } },
      ],
    },
  });
  assert.deepEqual(res, {
    profileId: "acp:odd",
    status: "live",
    models: [
      { id: "", label: "Odd Default (7)", isDefault: true },
      {
        id: "m1",
        label: "One",
        contextWindow: 2048,
        reasoningEfforts: ["1", "null"],
        thinkingVariants: ["on", "off"],
      },
      {
        id: "m2",
        label: "Two",
        description: "d",
        reasoningEfforts: ["low", "high"],
        thinkingVariants: ["on", "off"],
      },
      {
        id: "7",
        label: "7",
        isDefault: true,
        contextWindow: 100,
        reasoningEfforts: ["low", "high"],
        thinkingVariants: ["on", "off"],
      },
      { id: "m3", label: "3", reasoningEfforts: ["low", "high"], thinkingVariants: ["on", "off"] },
    ],
    configuredDefaultModel: "7",
  });
});

test("R1 (#61): resolveCodexAccountKey reads odd auth.json files as before", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "adept-auth-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".codex"));
  const key = (mode: string, sub: string) =>
    `${mode}:${createHash("sha256").update(`${mode}:${sub}`).digest("hex").slice(0, 12)}`;
  const withAuth = (text: string) => {
    fs.writeFileSync(path.join(home, ".codex", "auth.json"), text);
    return resolveCodexAccountKey(home);
  };
  assert.equal(withAuth("null"), key("default", "default"));
  assert.equal(withAuth("[]"), key("default", "default"));
  assert.equal(withAuth('"str"'), key("default", "default"));
  assert.equal(withAuth("{not json"), "default");
  assert.equal(withAuth(line({ tokens: null, auth_mode: 5, user: "x" })), key("5", "5"));
  assert.equal(
    withAuth(line({ authMode: "chatgpt", tokens: { account_id: 0 }, user: { email: "e@x" } })),
    key("chatgpt", "e@x"),
  );
  assert.equal(withAuth(line({ tokens: { account_id: "acc" }, email: "e@x" })), key("default", "acc"));
});

function codexProfile(executable: string): HarnessProfile {
  const builtin = BUILTIN_HARNESS_PROFILES.find(p => p.id === "codex");
  assert.ok(builtin);
  return { ...builtin, executable, nativeBinary: undefined, fallbackExecutable: undefined, searchSubdirs: [] };
}

test("R1 (#61): Codex models_cache.json with odd entries is read as before", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-models-odd-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const home = path.join(tmp, "home");
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  // The executable is never started: the cache answers first.
  const { script } = fakeAgent(t, { rpc: {} });
  fs.writeFileSync(
    path.join(home, ".codex", "models_cache.json"),
    line({
      models: [
        null,
        "s",
        { slug: 5 },
        { slug: "a", visibility: "hide" },
        {
          slug: "b",
          priority: "2",
          display_name: null,
          description: 5,
          default_reasoning_level: "low",
          supported_reasoning_levels: [null, "low", { effort: "high" }, { effort: "" }],
          additional_speed_tiers: "fast",
        },
        { slug: "c", priority: 1, supported_reasoning_levels: "x", additional_speed_tiers: ["fast"] },
      ],
    }),
  );
  const res = await discoverHarnessModels(codexProfile(script), { env: process.env, homeDir: home }, tmp);
  assert.equal(res.status, "cache");
  assert.deepEqual(res.models, [
    { id: "", label: "Codex Default", isDefault: true },
    { id: "c", label: "c", supportsFast: true },
    {
      id: "b",
      label: "b",
      reasoningEfforts: ["low", "high", "[object Object]"],
      defaultReasoning: "low",
      supportsFast: false,
    },
  ]);
});

test("R1 (#61): Codex app-server model/list replies with odd entries are read as before", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-models-live-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const home = path.join(tmp, "home");
  fs.mkdirSync(home);
  const discover = async (plan: Plan) =>
    discoverHarnessModels(codexProfile(fakeAgent(t, plan).script), { env: process.env, homeDir: home }, tmp);

  const live = await discover({
    rpc: {
      initialize: { before: ["null", "[]"], result: {} },
      "model/list": {
        result: {
          data: [
            { id: 5, displayName: null, name: "N" },
            { model: "m2", supportedReasoningEfforts: [null, "low", { reasoningEffort: "high" }, { effort: "" }] },
            { slug: "s3", description: 7 },
            "str",
          ],
        },
      },
    },
  });
  assert.equal(live.status, "live");
  assert.deepEqual(live.models, [
    { id: "", label: "Codex Default", isDefault: true },
    { id: "5", label: "N" },
    { id: "m2", label: "m2", reasoningEfforts: ["low", "high", "[object Object]"] },
    { id: "s3", label: "undefined" },
    { id: "undefined", label: "undefined" },
  ]);

  // An entry of null made the reply unreadable: discovery fell back to the default entry when the CLI exited.
  const withNull = await discover({
    rpc: { initialize: { result: {} }, "model/list": { result: { data: [{ id: "m1" }, null] }, exit: true } },
  });
  assert.equal(withNull.status, "default_only");
  assert.deepEqual(withNull.models, [{ id: "", label: "Codex Default", isDefault: true }]);

  // An empty `data` wins over `models`.
  const empty = await discover({
    rpc: { initialize: { result: {} }, "model/list": { result: { data: [], models: [{ id: "m1" }] }, exit: true } },
  });
  assert.equal(empty.status, "default_only");
});

test("R1 (#61): ACP model discovery reads odd initialize and session/new replies as before", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-models-acp-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const discover = async (plan: Plan) => {
    const profile: HarnessProfile = {
      id: "acp:odd-models",
      name: "Odd",
      transport: "acp",
      builtin: false,
      executable: fakeAgent(t, plan).script,
      arguments: [],
      envRefs: [],
      tier: "experimental",
    };
    return discoverHarnessModels(profile, { env: process.env, homeDir: tmp }, tmp, null, { timeoutMs: 10_000 });
  };

  const login = await discover({
    rpc: { initialize: { before: ["null", "[]", '"s"'], error: { message: "Please login first" } } },
  });
  assert.equal(login.status, "auth_required");
  assert.equal(login.message, "Please login first");

  const odd = await discover({ rpc: { initialize: { result: {} }, "session/new": { error: { message: { x: 1 } } } } });
  assert.equal(odd.status, "default_only");
  assert.equal(odd.message, "[object Object]");

  const live = await discover({
    rpc: {
      initialize: { result: {} },
      "session/new": { result: { models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: 1 }] } } },
    },
  });
  assert.equal(live.status, "live");
  assert.deepEqual(live.models, [
    { id: "", label: "Odd Default (1)", isDefault: true },
    { id: "m1", label: "1", isDefault: true },
  ]);
});

test("R1 (#61): a null line from an ACP agent is ignored instead of crashing the host", async t => {
  const { script } = fakeAgent(t, {
    rpc: {
      initialize: { before: ["null"], result: {} },
      "session/new": { result: { sessionId: "s-null" } },
      "session/prompt": {
        before: ["null", update({ sessionUpdate: "agent_message_chunk", content: { text: "ok" } })],
        result: { stopReason: "end_turn" },
      },
    },
  });
  const acp = new AcpTransport(script, [], process.env);
  t.after(() => acp.close());
  assert.equal((await acp.start(os.tmpdir(), null, "supervised")).remoteSessionId, "s-null");
  const { opts, rec } = turnOptions([]);
  assert.deepEqual(await acp.runTurn(opts), { outcome: "completed", text: "ok" });
  assert.ok(rec.wireIn.includes(null), "the null line still reaches the wire log");
});

test("R1 (#61): a null line or a non-string method from Codex is ignored instead of crashing the host", async t => {
  const { script } = fakeAgent(t, {
    rpc: {
      initialize: { before: ["null"], result: {} },
      "thread/start": { result: { thread: { id: "th-null" } } },
      "turn/start": {
        result: { turn: { id: "1" } },
        after: [
          "null",
          line({ jsonrpc: "2.0", id: 5, method: 5 }),
          line({ jsonrpc: "2.0", method: ["item/agentMessage/delta"], params: { delta: "not a method" } }),
          line({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "ok" } }),
          50,
          line({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { status: "completed" } } }),
        ],
      },
    },
  });
  const codex = new CodexAppServerTransport(script, [], process.env);
  t.after(() => codex.close());
  assert.equal((await codex.start(os.tmpdir(), null, "supervised")).remoteSessionId, "th-null");
  const { opts, rec } = turnOptions([]);
  const res = await codex.runTurn(opts);
  assert.equal(res.outcome, "completed");
  assert.equal(res.text, "ok");
  assert.ok(rec.wireIn.includes(null), "the null line still reaches the wire log");
  // A request whose method is not a string gets the same "not supported" error as an unknown method.
  assert.deepEqual(replyTo(rec.wireOut, 5), { error: { code: -32601, message: "Client does not support 5" } });
});
