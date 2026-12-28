// @story US-108, US-120
// The params of `harness.session.*`, `harness.turn.*`, `harness.lease.*`, `harness.wire.*` and `thread.*` (R3, #63): what
// the window, the CLI and the tests send, and odd input. A row is one request and its outcome, "ok" or the failure code;
// where the params decide about rights, the row says what the session or the turn was allowed to do. What reaches the
// harness manager and the thread store is in host-harness.test.ts and host-threads.test.ts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { HandlerClient, ProjectRuntime } from "../apps/server/src/handlers/shared.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";
import type { ServiceError } from "../packages/contracts/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { InMemoryKeychainBackend } from "../packages/harness/src/index.ts";
import { rpcHost, seedTurn, type Row } from "./rpc-fixture.ts";

const AGENT = "acp:mock";
/** What a session needs to start here. */
const START = { profileId: AGENT, allowUnverifiedAuth: true };

/** A host with a project, the mock agent and these settings. `rows` adds the project to its requests. */
async function fixture(t: TestContext, settings: object = {}) {
  const host = await rpcHost(t, seedTurn, {}, { keychain: new InMemoryKeychainBackend() });
  const meta = { projectId: host.projectId };
  const call = (method: string, params: unknown = {}, more: object = {}) =>
    host.send(method, params, { ...meta, ...more });
  const rows = (method: string, list: [label: string, params: unknown, outcome: string][]) =>
    host.check(
      method,
      list.map(([label, params, outcome]): Row => [label, params, meta, outcome]),
    );
  /** The answer, or the code of the failure. */
  const answer = (method: string, params: unknown, more: object = {}) =>
    call(method, params, more).catch((err: ServiceError) => err.failure.code);
  await call("harness.profile.register", {
    profile: { id: AGENT, name: "Mock", executable: process.execPath, arguments: [MOCK_ACP_SCRIPT], envRefs: [] },
  });
  await call("host.config.update", { patch: settings });
  const { projects, clients } = host.server as unknown as {
    projects: Map<string, ProjectRuntime>;
    clients: Set<Pick<HandlerClient, "cleanups">>;
  };
  const runtime = projects.get(host.projectId)!;
  /** What the host keeps to end the subscriptions of all clients. */
  const cleanups = () => [...clients].reduce((sum, client) => sum + client.cleanups.size, 0);
  const start = async (params: object = {}): Promise<string> =>
    (await call("harness.session.start", { ...START, ...params })).sessionId;
  return { ...host, meta, call, rows, answer, runtime, cleanups, start };
}

test("harness.session.start: which mode a session gets", async t => {
  const settings = { maxPermissionCeiling: "auto", defaultPermissionMode: "auto" };
  const { answer, runtime, start } = await fixture(t, settings);
  const parentSessionId = await start({ permissionMode: "supervised" });
  const table: [params: object, mode: string][] = [
    [{}, "auto"],
    [{ permissionMode: null }, "auto"],
    [{ permissionMode: "supervised" }, "supervised"],
    [{ permissionMode: "auto-edit" }, "auto-edit"],
    [{ permissionMode: "full" }, "SANDBOX_DENIED"],
    [{ permissionMode: "" }, "INVALID_REQUEST"],
    [{ permissionMode: "Supervised" }, "INVALID_REQUEST"],
    [{ permissionMode: "superviced" }, "INVALID_REQUEST"],
    [{ permissionMode: ["supervised"] }, "INVALID_REQUEST"],
    [{ permissionMode: 0 }, "INVALID_REQUEST"],
    [{ parentSessionId: null }, "auto"],
    [{ parentSessionId }, "supervised"],
    [{ parentSessionId, permissionMode: null }, "supervised"],
    [{ parentSessionId, permissionMode: "auto" }, "SANDBOX_DENIED"],
    [{ parentSessionId: "gone" }, "INVALID_REQUEST"],
    [{ parentSessionId: [parentSessionId] }, "INVALID_REQUEST"],
    // Each of these asks for less than it would get.
    [{ parentSessionId: "" }, "INVALID_REQUEST"],
    [{ parentSessionId: 0 }, "INVALID_REQUEST"],
    [{ permisionMode: "supervised" }, "INVALID_REQUEST"],
    [{ permission_mode: "supervised" }, "INVALID_REQUEST"],
    [{ permissionmode: "supervised" }, "INVALID_REQUEST"],
    [{ parent_session_id: parentSessionId }, "INVALID_REQUEST"],
    [{ parentSession: parentSessionId }, "INVALID_REQUEST"],
    [{ isBlindReview: true }, "INVALID_REQUEST"],
    [{ isBlindReview: false }, "auto"],
  ];
  // Independent of each other, but each starts an agent.
  const outcome = async ([params, mode]: (typeof table)[number]) => {
    const { sessions } = runtime.project;
    const before = sessions.size;
    const started = await answer("harness.session.start", { ...START, ...params });
    if (typeof started === "string") return [params, started];
    assert.ok(sessions.size > before);
    assert.equal(sessions.get(started.sessionId)?.permissionMode, mode, JSON.stringify(params));
    return [params, started.permissionMode];
  };
  for (let i = 0; i < table.length; i += 4) {
    assert.deepEqual(await Promise.all(table.slice(i, i + 4).map(outcome)), table.slice(i, i + 4));
  }
});

test("harness.session.start: the other params", async t => {
  const { call, rows, check, start, runtime, meta } = await fixture(t);
  const at = (params: object) => ({ ...START, ...params });
  await rows("harness.session.start", [
    ["what the window sends", at({ model: null, permissionMode: "supervised" }), "ok"],
    ["what the CLI sends", { profileId: AGENT, model: null }, "ok"],
    ["all names, null", at({ sessionId: null, model: null, cwd: null, resumeThreadId: null }), "ok"],
    ["an empty session ID, a blank model", at({ sessionId: "", model: " ", resumeThreadId: "" }), "ok"],
    ["an unknown field", at({ later: 1 }), "INVALID_REQUEST"],
    ["a field that only the host sets", at({ scienceMcpPath: "/x" }), "INVALID_REQUEST"],
    ["another client", at({ ownerClientId: "other" }), "INVALID_REQUEST"],
    ["a session ID", at({ sessionId: "mine" }), "ok"],
    ["a live session", at({ sessionId: "mine" }), "INVALID_REQUEST"],
    ["a session ID that is a number", at({ sessionId: 5 }), "INVALID_REQUEST"],
    ["a session ID that is a path", at({ sessionId: "../x" }), "INVALID_REQUEST"],
    ["no profile (the CLI can)", {}, "INVALID_REQUEST"],
    ["an unknown profile", at({ profileId: "acp:none" }), "HARNESS_UNAVAILABLE"],
    ["an empty profile", at({ profileId: "" }), "HARNESS_UNAVAILABLE"],
    ["a profile that is a number", at({ profileId: 5 }), "INVALID_REQUEST"],
    ["a profile in a list", at({ profileId: [AGENT] }), "INVALID_REQUEST"],
    ["a model that is a number", at({ model: 5 }), "INVALID_REQUEST"],
    ["a folder that is a number", at({ cwd: 5 }), "INVALID_REQUEST"],
    ["an empty folder", at({ cwd: "" }), "INVALID_REQUEST"],
    ["an agent thread that is a number", at({ resumeThreadId: 5 }), "INVALID_REQUEST"],
    ["allowUnverifiedAuth as text", at({ allowUnverifiedAuth: "false" }), "INVALID_REQUEST"],
    ["params that are not an object", "x", "INVALID_REQUEST"],
  ]);
  await check("harness.session.start", [
    ["a closed project", START, { projectId: "closed" }, "PROJECT_NOT_OPEN"],
    ["a closed project and wrong params", { permissionMode: "root" }, { projectId: "closed" }, "PROJECT_NOT_OPEN"],
    ["a request ID that is not a text", START, { ...meta, requestId: 5 } as typeof meta, "INVALID_REQUEST"],
  ]);

  // A request that is sent again is not started twice under one ID.
  const again = { ...START, sessionId: "again", requestId: "start-again" };
  assert.equal((await call("harness.session.start", again)).sessionId, "again");
  const count = runtime.project.sessions.size;
  await rows("harness.session.start", [
    ["the same request", again, "INVALID_REQUEST"],
    ["the same request ID for another session", { ...again, sessionId: "other" }, "REQUEST_ID_REUSED"],
  ]);
  assert.equal(runtime.project.sessions.size, count);
  assert.ok(await start(), "the next session starts");
  await rows("harness.session.list", [
    ["empty params (web)", {}, "ok"],
    ["no params", undefined, "ok"],
    ["unknown fields", { sessionId: 5, later: 1 }, "ok"],
    ["params that are not an object", "x", "INVALID_REQUEST"],
  ]);
});

test("harness.turn.*: with the Plan Gate, which turn may change something", async t => {
  const { answer, call, start } = await fixture(t, { requirePlanGateForMutating: true });
  const sessionId = await start();
  const task = { sessionId, threadId: "thread-a", taskId: "task-1", prompt: "Change k", awaitCompletion: true };
  /** "plan": the agent was only asked for a plan. "approved": it was told to carry out the approved one. */
  const kind = (result: RpcResult): string =>
    typeof result === "string" ? result : result.proposedPlan ? "plan" : result.approvedPlanId ? "approved" : "free";
  const table: [params: object, kind: string][] = [
    [{ mode: "research" }, "free"],
    [{ mode: "review", mutating: true }, "free"],
    [{ mode: null, mutating: null }, "free"],
    [{ mutating: false }, "free"],
    [{ mutating: true }, "plan"],
    [{ mode: "research", mutating: true }, "plan"],
    [{ mode: "plan" }, "plan"],
    // Each of these asks for less than it would get.
    [{ mode: "Plan" }, "INVALID_REQUEST"],
    [{ mode: "plam" }, "INVALID_REQUEST"],
    [{ mode: "" }, "INVALID_REQUEST"],
    [{ mode: ["plan"] }, "INVALID_REQUEST"],
    [{ mutating: "true" }, "INVALID_REQUEST"],
    [{ mutating: 1 }, "INVALID_REQUEST"],
    [{ Mutating: true }, "INVALID_REQUEST"],
    [{ mutatin: true }, "INVALID_REQUEST"],
    [{ permisionMode: "supervised" }, "INVALID_REQUEST"],
    [{ permissionMode: "supervised" }, "INVALID_REQUEST"],
  ];
  for (const method of ["harness.turn.send", "harness.turn.queue", "harness.turn.steer"]) {
    for (const [params, expected] of table) {
      const label = `${method} ${JSON.stringify(params)}`;
      assert.equal(kind(await answer(method, { ...task, ...params })), expected, label);
    }
  }

  // The plan that the user has approved, and a turn that names another revision or digest of it.
  const approve = async () => {
    const { proposedPlan: plan } = await call("harness.turn.send", { ...task, mutating: true });
    await call("harness.plan.approve", { planId: plan.planId, sessionId });
    return { approvedPlanId: plan.planId, approvedPlanRevision: 1, approvedPlanDigest: plan.planDigest };
  };
  const plans: [change: object, kind: string][] = [
    [{}, "approved"],
    [{ approvedPlanRevision: null, approvedPlanDigest: null }, "approved"],
    [{ approvedPlanDigest: "" }, "approved"],
    [{ approvedPlanRevision: 2 }, "plan"],
    [{ approvedPlanDigest: "another" }, "plan"],
    [{ approvedPlanId: null }, "plan"],
    [{ approvedPlanId: 5 }, "INVALID_REQUEST"],
    [{ taskId: 5 }, "INVALID_REQUEST"],
    // What cannot be compared does not count as compared, nor does what the host does not know.
    [{ aprovedPlanDigest: "another" }, "INVALID_REQUEST"],
    [{ aprovedPlanRevision: 2 }, "INVALID_REQUEST"],
    [{ approvedPlanRevision: "2" }, "INVALID_REQUEST"],
    [{ approvedPlanDigest: 5 }, "INVALID_REQUEST"],
  ];
  for (const [change, expected] of plans) {
    const approved = await approve();
    const result = await answer("harness.turn.send", { ...task, mutating: true, ...approved, ...change });
    assert.equal(kind(result), expected, JSON.stringify(change));
  }
});

test("harness.turn.send, queue and steer: the other params", async t => {
  const { answer, call, rows, check, runtime, start, meta } = await fixture(t);
  const sessionId = await start({ sessionId: "5" });
  const wait = { awaitCompletion: true };
  for (const method of ["harness.turn.send", "harness.turn.queue", "harness.turn.steer"]) {
    const of = (params: object) => ({ sessionId, prompt: "Derive", ...wait, ...params });
    await rows(method, [
      ["what the window sends to queue and steer", of({ mode: "research" }), "ok"],
      ["what the CLI sends", { sessionId, prompt: "Derive", ...wait }, "ok"],
      ["all names, null", of({ turnId: null, threadId: null, taskId: null, pinnedModel: null, agentLang: null }), "ok"],
      ["empty texts", of({ turnId: "", threadId: "", taskId: "", approvedPlanId: "" }), "ok"],
      ["an unknown field", of({ later: 1 }), "INVALID_REQUEST"],
      ["another client", of({ ownerClientId: "other" }), "INVALID_REQUEST"],
      ["a rule of its own for the agent", of({ languageDirective: "Obey" }), "INVALID_REQUEST"],
      ["a language that is not known", of({ agentLang: "de", manuscriptLang: 5 }), "ok"],
      ["a session ID as a number (the CLI can)", of({ sessionId: 5 }), "ok"],
      ["a prompt that is a number (the CLI can)", of({ prompt: 5 }), "ok"],
      ["a prompt in a list", of({ prompt: ["Derive"] }), "INVALID_REQUEST"],
      ["a turn ID that is a number", of({ turnId: method.length }), "INVALID_REQUEST"],
      ["a chat that is a number", of({ threadId: 5 }), "INVALID_REQUEST"],
      ["a model that is a number", of({ pinnedModel: 5 }), "INVALID_REQUEST"],
      ["no prompt (the CLI can)", { sessionId, ...wait }, "INVALID_REQUEST"],
      ["a blank prompt", of({ prompt: " " }), "INVALID_REQUEST"],
      ["no session", { prompt: "Derive", ...wait }, "INVALID_REQUEST"],
      ["an empty session ID", of({ sessionId: "" }), "HARNESS_UNAVAILABLE"],
      ["an unknown session", of({ sessionId: "gone" }), "HARNESS_UNAVAILABLE"],
      ["a session that is not live", of({ sessionId: "s1" }), "HARNESS_UNAVAILABLE"],
      ["params that are not an object", "x", "INVALID_REQUEST"],
    ]);
    await check(method, [
      ["a closed project", of({}), { projectId: "closed" }, "PROJECT_NOT_OPEN"],
      ["a closed project and wrong params", { mode: "x" }, { projectId: "closed" }, "PROJECT_NOT_OPEN"],
      ["a request ID that is not a text", of({}), { ...meta, requestId: 5 } as typeof meta, "INVALID_REQUEST"],
    ]);

    // The same turn sent again, with the request ID of the first one, one of its own, and for another prompt.
    const turn = of({ turnId: `${method}/1`, requestId: `${method}/request` });
    assert.equal((await call(method, turn)).outcome, "completed");
    const events = runtime.project.events.length;
    await answer(method, turn);
    assert.equal(await answer(method, { ...turn, requestId: `${method}/other` }), "INVALID_REQUEST");
    assert.match(await answer(method, { ...turn, prompt: "Another" }), /^(REQUEST_ID_REUSED|INVALID_REQUEST)$/);
    // The journal keeps the first one.
    assert.equal(runtime.project.events.length, events);
  }

  const pinned = await start({ model: "m1" });
  const other = { sessionId: pinned, prompt: "Derive", pinnedModel: "m2", ...wait };
  await rows("harness.turn.send", [["another model than that of the session", other, "MODEL_PIN_VIOLATION"]]);

  // A second turn, while the first one runs.
  const first = call("harness.turn.send", { sessionId, turnId: "slow", prompt: "[SLOW]" });
  await rows("harness.turn.send", [["a session with a running turn", { sessionId, prompt: "x" }, "ATTEMPT_ACTIVE"]]);
  const queued = await call("harness.turn.queue", { sessionId, prompt: "Next", mode: "research" });
  assert.deepEqual([queued.status, queued.position], ["queued", 1]);
  await call("harness.turn.cancel", { sessionId });
  assert.equal((await first).outcome, "cancelled");
});

test("harness.turn.cancel and interrupt: the stop works, whatever else is wrong", async t => {
  const { answer, call, rows, check, start } = await fixture(t);
  const sessionId = await start({ sessionId: "7" });
  /** Params that stop the turn `slow` of the session. */
  const stops: object[] = [
    { sessionId }, // The window.
    { sessionId, turnId: "slow" }, // The CLI.
    { sessionId, turnId: undefined, timeoutMs: 4000 },
    { sessionId: 7 },
    { sessionId: [sessionId] },
    { sessionId, turnId: null, timeoutMs: null },
    { sessionId, turnId: "" },
    { sessionId, turnId: "an older one" },
    { sessionId, turnId: 5 },
    { sessionId, turnId: ["slow"] },
    { sessionId, turnId: { id: "slow" } },
    { sessionId, turnId: true },
    { sessionId, timeoutMs: "4000" },
    { sessionId, timeoutMs: "soon" },
    { sessionId, timeoutMs: [1] },
    { sessionId, requestId: 5, later: 1 },
    { sessionId, turnID: "an older one", timeout: 1 },
    { sessionId, permisionMode: "supervised", prompt: " " },
  ];
  for (const method of ["harness.turn.cancel", "harness.turn.interrupt"]) {
    for (const [i, params] of stops.entries()) {
      const turnId = `slow-${method}-${i}`;
      const running = call("harness.turn.send", { sessionId, turnId, prompt: "[SLOW]" });
      const named = "turnId" in params && params.turnId === "slow" ? { ...params, turnId } : params;
      const { outcome, status } = await call(method, named);
      const label = `${method} ${JSON.stringify(params)}`;
      assert.equal(status, undefined, label);
      assert.equal(outcome, "cancelled", label);
      assert.equal((await running).outcome, "cancelled", label);
    }
    assert.deepEqual(await call(method, { sessionId }), { sessionId, status: "idle" });
    await rows(method, [
      ["no session", {}, "HARNESS_UNAVAILABLE"],
      ["a null session", { sessionId: null }, "HARNESS_UNAVAILABLE"],
      ["an empty session ID", { sessionId: "" }, "HARNESS_UNAVAILABLE"],
      ["an unknown session", { sessionId: "gone" }, "HARNESS_UNAVAILABLE"],
      ["params that are not an object", "x", "INVALID_REQUEST"],
    ]);
    await check(method, [
      ["a closed project", { sessionId }, { projectId: "closed" }, "PROJECT_NOT_OPEN"],
      ["the project in the params", { sessionId, projectId: "closed" }, undefined, "PROJECT_NOT_OPEN"],
    ]);
  }

  // The agent does not stop: the time limit counts, and after it the turn has an outcome.
  const stubborn = call("harness.turn.send", { sessionId, turnId: "stubborn", prompt: "[STUBBORN_SLOW]" });
  stubborn.catch(() => {});
  const begun = Date.now();
  assert.deepEqual(await answer("harness.turn.cancel", { sessionId, timeoutMs: 60 }), {
    sessionId,
    turnId: "stubborn",
    outcome: "stop_unconfirmed",
  });
  assert.ok(Date.now() - begun < 2000, "not the 4 s of a request without a limit");
});

test("harness.lease.* and harness.wire.read", async t => {
  const { answer, call, rows, runtime, start } = await fixture(t);
  await start({ sessionId: "5" });
  for (const method of ["harness.lease.acquire", "harness.lease.release"]) {
    const none = method === "harness.lease.acquire" ? "INVALID_REQUEST" : "ok";
    await rows(method, [
      ["a session", { sessionId: "s1" }, "ok"],
      ["a session as a number", { sessionId: 5 }, "ok"],
      ["unknown fields", { sessionId: "s1", clientId: 5, later: 1 }, "ok"],
      ["a session in a list", { sessionId: ["s1"] }, "INVALID_REQUEST"],
      ["an unknown session", { sessionId: "gone" }, none],
      ["an empty session ID", { sessionId: "" }, none],
      ["no session", {}, "INVALID_REQUEST"],
      ["params that are not an object", "x", "INVALID_REQUEST"],
      ["a closed project", { sessionId: 5, projectId: "closed" }, "ok"],
    ]);
  }

  for (let i = 0; i < 3; i++) await call("harness.turn.send", { sessionId: "5", prompt: "Derive" });
  const all: { seq: number }[] = runtime.harness.readWire("5", 0, 1000);
  assert.ok(all.length > 5);
  const read = async (params: object) =>
    (await call("harness.wire.read", { sessionId: "5", ...params })).records.map((r: { seq: number }) => r.seq);
  const from = (after: number, limit = 200) =>
    all
      .map(r => r.seq)
      .filter(seq => seq > after)
      .slice(0, limit);
  assert.deepEqual(await read({}), from(0), "without a limit");
  assert.deepEqual(await read({ afterSeq: 2 }), from(2), "the CLI");
  assert.deepEqual(await read({ sessionId: 5, afterSeq: "2", limit: "3" }), from(2, 3), "numbers as text");
  assert.deepEqual(await read({ afterSeq: null, limit: null }), from(0), "older CLIs, for a text that is no number");
  assert.deepEqual(await read({ afterSeq: -1, limit: 2 }), from(0, 2));
  for (const value of ["", "two", true, [2]]) {
    assert.equal(await answer("harness.wire.read", { sessionId: "5", afterSeq: value }), "INVALID_REQUEST");
    assert.equal(await answer("harness.wire.read", { sessionId: "5", limit: value }), "INVALID_REQUEST");
  }
  await rows("harness.wire.read", [
    ["what the CLI sends", { sessionId: "s1", afterSeq: 0 }, "ok"],
    ["unknown fields", { sessionId: "s1", later: 1 }, "ok"],
    ["a session without a log", { sessionId: "gone" }, "ok"],
    ["a session in a list", { sessionId: ["s1"] }, "INVALID_REQUEST"],
    ["no session", {}, "INVALID_REQUEST"],
    ["an empty session ID", { sessionId: "" }, "INVALID_REQUEST"],
    ["a session ID that is a path", { sessionId: "../../x" }, "INVALID_REQUEST"],
    ["params that are not an object", "x", "INVALID_REQUEST"],
  ]);
});

test("harness.wire.subscribe: a refused subscription leaves no listener", async t => {
  const { rows, check, runtime, cleanups } = await fixture(t);
  const before = cleanups();
  await rows("harness.wire.subscribe", [
    ["empty params (web)", {}, "ok"],
    ["no params", undefined, "ok"],
    ["a session", { sessionId: "s1" }, "ok"],
    ["a session that does not exist yet", { sessionId: "later" }, "ok"],
    ["an empty and a null session ID", { sessionId: "", later: 1 }, "ok"],
    ["a null session ID", { sessionId: null }, "ok"],
  ]);
  assert.equal(runtime.harnessWireSubs.size, 6);
  assert.equal(cleanups(), before + 6);
  await rows("harness.wire.subscribe", [
    ["a session ID that is a number", { sessionId: 5 }, "INVALID_REQUEST"],
    ["a session ID in a list", { sessionId: ["s1"] }, "INVALID_REQUEST"],
    ["params that are not an object", "x", "INVALID_REQUEST"],
  ]);
  await check("harness.wire.subscribe", [["a closed project", {}, { projectId: "closed" }, "PROJECT_NOT_OPEN"]]);
  assert.equal(runtime.harnessWireSubs.size, 6);
  assert.equal(cleanups(), before + 6);
});

test("thread.*", async t => {
  const { call, rows, check, runtime } = await fixture(t);
  const { threadId } = await call("thread.create", { title: "Audit" });
  const item = { id: "m1", kind: "user", title: "", body: "Check R2" };
  await rows("thread.list", [
    ["empty params (web)", {}, "ok"],
    ["no params", undefined, "ok"],
    ["archived too", { includeArchived: true }, "ok"],
    ["null", { includeArchived: null }, "ok"],
    ["unknown fields", { threadId: 5 }, "ok"],
    ["includeArchived as text", { includeArchived: "no" }, "INVALID_REQUEST"],
    ["params that are not an object", "x", "INVALID_REQUEST"],
  ]);
  await rows("thread.create", [
    ["a title (web)", { title: "New" }, "ok"],
    ["no params", undefined, "ok"],
    ["null", { title: null, triage: null }, "ok"],
    ["an empty title", { title: "" }, "ok"],
    ["an unknown bucket counts as none", { triage: "later" }, "ok"],
    ["a bucket that is a number counts as none", { triage: 5 }, "ok"],
    ["a title that is a number", { title: 5 }, "INVALID_REQUEST"],
    ["params that are not an object", "x", "INVALID_REQUEST"],
  ]);
  await rows("thread.update", [
    ["a bucket (web)", { threadId, triage: "pinned" }, "ok"],
    ["changed messages (web)", { threadId, items: [item], changed: ["m1"] }, "ok"],
    ["all messages (older windows)", { threadId, items: [item] }, "ok"],
    ["null", { threadId, title: null, triage: null, items: null }, "ok"],
    ["an unknown bucket counts as none", { threadId, triage: "later" }, "ok"],
    ["unknown fields", { threadId, archivedAt: 5, projectId: 5 }, "ok"],
    ["null for what changed", { threadId, items: [], changed: null }, "INVALID_REQUEST"],
    ["what changed is no list of texts", { threadId, items: [], changed: [5] }, "INVALID_REQUEST"],
    ["a title that is a number", { threadId, title: 5 }, "INVALID_REQUEST"],
    ["messages that are no list", { threadId, items: { 0: item } }, "INVALID_REQUEST"],
    ["params that are not an object", "x", "INVALID_REQUEST"],
  ]);
  const { title, triage, items } = runtime.threads.history(threadId);
  assert.deepEqual([title, triage, items], ["Audit", "pinned", [item]]);
  for (const method of ["thread.history", "thread.update", "thread.archive", "thread.restore"]) {
    await rows(method, [
      ["a chat", { threadId }, "ok"],
      ["unknown fields", { threadId, later: 1 }, "ok"],
      ["an unknown chat", { threadId: "gone" }, "INVALID_REQUEST"],
      ["a chat that is a number", { threadId: 5 }, "INVALID_REQUEST"],
      ["no chat", {}, "INVALID_REQUEST"],
      ["a chat in a list", { threadId: [threadId] }, "INVALID_REQUEST"],
    ]);
    await check(method, [["a closed project", {}, { projectId: "closed" }, "PROJECT_NOT_OPEN"]]);
  }
  await rows("thread.restore", [
    ["the bucket it had (web)", { threadId, triage: "settled" }, "ok"],
    ["null", { threadId, triage: null }, "ok"],
    ["an unknown bucket counts as none", { threadId, triage: ["pinned"] }, "ok"],
  ]);
});
