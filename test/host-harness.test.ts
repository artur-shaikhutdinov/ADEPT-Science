// @story US-108, US-120
// What the sessions and turns of the agents must keep while they move out of `host.ts` (R3, #63): `harness.approval.*`,
// `harness.plan.*`, `harness.session.*`, `harness.turn.*`, `harness.lease.*`, `harness.events.subscribe` and
// `harness.wire.*`. Which params reach the harness manager and in which form, in whose name, who gets the lease, which
// permission mode a session gets, and what the inbox and the subscribers are sent. The params of the approvals and plans
// are in rpc-method-params.test.ts and rpc-plan-review-params.test.ts, the order of the answer and the first events of a
// subscription in host-projects.test.ts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { HostClient } from "../apps/server/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";
import type { NormalizedTurnEvent, RpcEvtFrame, ServiceError, WireRecord } from "../packages/contracts/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { InMemoryKeychainBackend, type HarnessManager } from "../packages/harness/src/index.ts";
import type { Project } from "../packages/storage/src/index.ts";
import { rpcHost, seedPlans, seedTurn, STEPS } from "./rpc-fixture.ts";

const AGENT = "acp:mock";

type Client = {
  name: string;
  /** The ID that the host gave to this connection. */
  clientId: string;
  client: HostClient;
  call: (method: string, params?: object, meta?: object) => Promise<RpcResult>;
  refused: (method: string, params?: object) => Promise<[code: string, message: string]>;
};

/** A host with one project, and two clients of it: one over IPC and one over WebSocket. */
async function harnessHost(t: TestContext, seed: (project: Project) => void = seedTurn) {
  const host = await rpcHost(t, seed, {}, { keychain: new InMemoryKeychainBackend() });
  const { harness, harnessEventSubs, harnessWireSubs } = host.server.openProject(host.root);
  const { clients } = host.server as unknown as { clients: Set<{ clientId: string }> };
  const connect = async (transport: "ipc" | "ws"): Promise<Client> => {
    const { client } = await HostClient.connect({ hostDir: path.join(host.base, "host"), transport });
    t.after(() => client.close());
    const { clientId } = [...clients].at(-1)!;
    const call = (method: string, params: object = {}, meta: object = {}) =>
      client.requestByName<RpcResult>(method, params as Record<string, unknown>, {
        projectId: host.projectId,
        ...meta,
      });
    const refused = (method: string, params: object = {}) =>
      call(method, params).then(
        () => assert.fail(`${method} must fail`),
        (err: ServiceError): [string, string] => [err.failure.code, err.failure.message],
      );
    return { name: `over ${transport}`, clientId, client, call, refused };
  };
  const ipc = await connect("ipc");
  const ws = await connect("ws");
  return { ...host, harness, harnessEventSubs, harnessWireSubs, ipc, ws };
}

type ManagerMethod = {
  [K in keyof HarnessManager]: HarnessManager[K] extends (...args: never[]) => unknown ? K : never;
}[keyof HarnessManager];

/** Answers for the manager: each call is kept with its arguments, and nothing starts. */
function answerFor(t: TestContext, harness: HarnessManager, answers: Partial<Record<ManagerMethod, () => unknown>>) {
  const calls: unknown[][] = [];
  for (const [name, answer] of Object.entries(answers) as [ManagerMethod, () => unknown][]) {
    t.mock.method(harness, name, ((...args: unknown[]) => {
      calls.push([name, ...args]);
      return answer();
    }) as never);
  }
  /** The calls since the last time. */
  return () => calls.splice(0);
}

const registerAgent = ({ call }: Client) =>
  call("harness.profile.register", {
    profile: { id: AGENT, name: "Mock", executable: process.execPath, arguments: [MOCK_ACP_SCRIPT], envRefs: [] },
  });

test("harness.session.start: what reaches the manager, in the name of the client that asked", async t => {
  const { harness, ipc, ws, root } = await harnessHost(t);
  const sub = path.join(root, "sub");
  fs.mkdirSync(sub, { recursive: true });
  const realSub = fs.realpathSync(sub);
  const calls = answerFor(t, harness, { startSession: async () => ({ sessionId: "new" }) });
  const nothing = {
    sessionId: undefined,
    requestId: undefined,
    profileId: "",
    model: null,
    permissionMode: undefined,
    parentSessionId: null,
    cwd: undefined,
    allowUnverifiedAuth: false,
  };
  const all = {
    sessionId: "mine",
    profileId: AGENT,
    model: "m",
    permissionMode: "auto",
    parentSessionId: "parent",
    cwd: "sub",
    allowUnverifiedAuth: true,
    resumeThreadId: "thread-1",
  };
  const rows: [params: object, meta: object, expected: object][] = [
    // No mode is not "supervised" here: the manager takes the default of the settings.
    [{}, {}, nothing],
    [all, {}, { ...nothing, ...all, cwd: realSub }],
    [{ requestId: "in-params" }, {}, { ...nothing, requestId: "in-params" }],
    [{ requestId: "in-params" }, { requestId: "in-meta" }, { ...nothing, requestId: "in-meta" }],
    [
      { model: "", permissionMode: "full", allowUnverifiedAuth: false, resumeThreadId: "" },
      {},
      { ...nothing, model: "", permissionMode: "full" },
    ],
    [
      { sessionId: null, cwd: null, resumeThreadId: null, allowUnverifiedAuth: null, permissionMode: null },
      {},
      nothing,
    ],
    [{ isBlindReview: false }, {}, nothing],
  ];
  for (const { name, clientId, call, refused } of [ipc, ws]) {
    for (const badCwd of ["/work", ".."]) {
      assert.equal(
        (await refused("harness.session.start", { cwd: badCwd }))[0],
        "INVALID_REQUEST",
        `${name}: ${badCwd}`,
      );
    }
    for (const [params, meta, expected] of rows) {
      const answer = await call("harness.session.start", { profileId: "", ...params }, meta);
      assert.deepEqual(answer, { sessionId: "new" });
      assert.deepEqual(calls(), [["startSession", { ...expected, ownerClientId: clientId }]], name);
    }
    // A client cannot speak for another one, nor ask for what only the host sets.
    for (const field of ["ownerClientId", "clientId", "scienceMcpPath"]) {
      const refusal = await refused("harness.session.start", { profileId: "", [field]: "other" });
      assert.deepEqual(refusal, ["INVALID_REQUEST", `Unknown field: ${field}`], name);
      assert.deepEqual(calls(), [], name);
    }
  }
  assert.notEqual(ipc.clientId, ws.clientId);
});

test("harness.session.start: supervised by default, never above the ceiling or the parent", async t => {
  const { ipc, ws, journal } = await harnessHost(t);
  await registerAgent(ipc);
  const start = (from: Client, params: object = {}) =>
    from.call("harness.session.start", { profileId: AGENT, allowUnverifiedAuth: true, ...params });
  const code = async (from: Client, params: object) =>
    (await from.refused("harness.session.start", { profileId: AGENT, allowUnverifiedAuth: true, ...params }))[0];

  const supervised = await start(ws);
  assert.equal(supervised.permissionMode, "supervised");
  const recorded = journal().at(-1)!;
  assert.deepEqual([recorded.type, recorded.data.permissionMode], ["SessionStarted", "supervised"]);

  const before = journal().length;
  for (const from of [ipc, ws]) {
    assert.equal(await code(from, { permissionMode: "auto" }), "SANDBOX_DENIED", from.name);
    assert.equal(await code(from, { permissionMode: "full" }), "SANDBOX_DENIED", from.name);
    assert.equal(await code(from, { permissionMode: "root" }), "INVALID_REQUEST", from.name);
  }

  await ipc.call("host.config.update", { patch: { maxPermissionCeiling: "auto", defaultPermissionMode: "auto" } });
  for (const from of [ipc, ws]) {
    assert.equal(await code(from, { permissionMode: "full" }), "SANDBOX_DENIED", from.name);
    const parentSessionId = supervised.sessionId;
    assert.equal(await code(from, { parentSessionId, permissionMode: "auto" }), "SANDBOX_DENIED", from.name);
  }
  assert.equal(journal().length, before, "a refused session leaves no event");
  // The default of the settings is above this parent, so a child that asks for no mode gets the one of its parent.
  for (const [from, params] of [
    [ipc, {}],
    [ws, { permissionMode: null }],
  ] as const) {
    const child = await start(from, { parentSessionId: supervised.sessionId, ...params });
    assert.equal(child.permissionMode, "supervised", from.name);
    assert.equal(journal().at(-1)!.data.permissionMode, "supervised");
  }

  const auto = await start(ws);
  assert.equal(auto.permissionMode, "auto");
  assert.equal((await start(ws, { permissionMode: "supervised" })).permissionMode, "supervised");
  const child = await start(ws, { parentSessionId: auto.sessionId, permissionMode: "auto" });
  assert.equal(child.permissionMode, "auto");

  const { sessions } = await ws.call("harness.session.list");
  const listed = new Map(sessions.map((s: { sessionId: string }) => [s.sessionId, s]));
  assert.deepEqual(listed.get(child.sessionId), {
    ...(listed.get(child.sessionId) as object),
    permissionMode: "auto",
    parentSessionId: auto.sessionId,
    live: true,
    activeTurnId: null,
  });
  assert.deepEqual((listed.get("s1") as { live: boolean }).live, false);
});

const EN =
  "[ADEPT Language Policy: Reply to the user strictly in English (EN), regardless of the language of the user's message.";
const RU =
  "[ADEPT Language Policy: Отвечай пользователю строго на русском языке (RU), независимо от языка сообщения пользователя.";
const PAPER_EN = " Write manuscript/LaTeX text in English (EN).";
const PAPER_RU = " Пиши текст рукописи и LaTeX на русском языке (RU).";

test("harness.turn.send, queue and steer: what reaches the manager, in the name of the client that asked", async t => {
  const { harness, ipc, ws } = await harnessHost(t);
  const calls = answerFor(t, harness, {
    sendTurn: async () => ({ turnId: "sent" }),
    queueTurn: async () => ({ turnId: "queued" }),
    steerTurn: async () => ({ turnId: "steered" }),
  });
  const nothing = { sessionId: "", turnId: undefined, requestId: undefined, prompt: "", pinnedModel: undefined };
  const all = {
    sessionId: "s1",
    turnId: "t9",
    threadId: "thread-a",
    taskId: "task-1",
    prompt: " Change k ",
    mode: "research",
    mutating: true,
    approvedPlanId: "p1",
    approvedPlanRevision: 2,
    approvedPlanDigest: "d",
    pinnedModel: "m",
  };
  const rows: [params: object, meta: object, expected: object][] = [
    [{}, {}, nothing],
    [all, {}, { ...nothing, ...all }],
    [{ requestId: "in-params" }, {}, { ...nothing, requestId: "in-params" }],
    [{ requestId: "in-params" }, { requestId: "in-meta" }, { ...nothing, requestId: "in-meta" }],
    [{ mode: "plan" }, {}, { ...nothing, mode: "plan" }],
    [{ mode: "review" }, {}, { ...nothing, mode: "review" }],
    [{ mode: null, mutating: null, approvedPlanRevision: null, turnId: null }, {}, nothing],
    [
      { approvedPlanRevision: 0, mutating: false, pinnedModel: null },
      {},
      { ...nothing, approvedPlanRevision: 0, pinnedModel: null },
    ],
    [{ threadId: "", taskId: "", approvedPlanId: "", approvedPlanDigest: "" }, {}, nothing],
    [{ sessionId: 5, prompt: 5 }, {}, { ...nothing, sessionId: "5", prompt: "5" }],
    // The directive is made here. The language of the paper alone changes nothing.
    [{ agentLang: "en" }, {}, { ...nothing, languageDirective: `${EN}]` }],
    [{ agentLang: "en", manuscriptLang: "en" }, {}, { ...nothing, languageDirective: `${EN}${PAPER_EN}]` }],
    [{ agentLang: "en", manuscriptLang: "ru" }, {}, { ...nothing, languageDirective: `${EN}${PAPER_RU}]` }],
    [{ agentLang: "ru" }, {}, { ...nothing, languageDirective: `${RU}]` }],
    [{ agentLang: "ru", manuscriptLang: "en" }, {}, { ...nothing, languageDirective: `${RU}${PAPER_EN}]` }],
    [{ agentLang: "ru", manuscriptLang: "ru" }, {}, { ...nothing, languageDirective: `${RU}${PAPER_RU}]` }],
    [{ agentLang: "ru", manuscriptLang: "de" }, {}, { ...nothing, languageDirective: `${RU}]` }],
    [{ agentLang: "de", manuscriptLang: "ru" }, {}, nothing],
    [{ manuscriptLang: "ru" }, {}, nothing],
    [{ permissionMode: null }, {}, nothing],
  ];
  // Only a queued turn is not waited for by default.
  const waits: [given: unknown, byDefault: boolean, queued: boolean][] = [
    [undefined, true, false],
    [true, true, true],
    [false, false, false],
    [null, true, false],
  ];
  for (const [method, name, answer] of [
    ["harness.turn.send", "sendTurn", "sent"],
    ["harness.turn.queue", "queueTurn", "queued"],
    ["harness.turn.steer", "steerTurn", "steered"],
  ]) {
    const queue = method === "harness.turn.queue";
    for (const from of [ipc, ws]) {
      const own = { ownerClientId: from.clientId };
      for (const [params, meta, expected] of rows) {
        const sent = await from.call(method, { sessionId: "", prompt: "", ...params }, meta);
        assert.deepEqual(sent, { turnId: answer });
        const label = `${method} ${JSON.stringify(params)} ${from.name}`;
        assert.deepEqual(calls(), [[name, { ...expected, ...own, awaitCompletion: !queue }]], label);
      }
      for (const field of ["ownerClientId", "clientId", "languageDirective"]) {
        const refusal = await from.refused(method, { sessionId: "", prompt: "", [field]: "other" });
        assert.deepEqual(refusal, ["INVALID_REQUEST", `Unknown field: ${field}`], `${method} ${from.name}`);
        assert.deepEqual(calls(), [], `${method} ${field} ${from.name}`);
      }
      for (const [awaitCompletion, byDefault, queued] of waits) {
        await from.call(method, { sessionId: "", prompt: "", awaitCompletion });
        const expected = { ...nothing, ...own, awaitCompletion: queue ? queued : byDefault };
        assert.deepEqual(calls(), [[name, expected]], `${method}, awaitCompletion: ${awaitCompletion}`);
      }
    }
  }
});

test("harness.turn.interrupt, cancel, wire.read and session.list: what reaches the manager", async t => {
  const { harness, ipc, ws } = await harnessHost(t);
  const calls = answerFor(t, harness, {
    cancelTurn: async () => ({ status: "idle" }),
    readWire: () => ["record"],
    listSessions: () => ["session"],
  });
  const cancels: [params: object, ...expected: unknown[]][] = [
    [{}, "", undefined, 4000],
    [{ sessionId: "s1", turnId: "t1", timeoutMs: 120 }, "s1", "t1", 120],
    [{ sessionId: 5, turnId: 5, timeoutMs: "120" }, "5", "5", 4000],
    [{ turnId: ["t1"], timeoutMs: 0 }, "", undefined, 0],
    [{ sessionId: "s1", turnID: "t1", timeout: 1, later: 1 }, "s1", undefined, 4000],
  ];
  const reads: [params: object, ...expected: unknown[]][] = [
    [{ sessionId: "" }, "", 0, 200],
    [{ sessionId: "s1", afterSeq: 7, limit: 3 }, "s1", 7, 3],
    [{ sessionId: 5, afterSeq: "7", limit: "3" }, "5", 7, 3],
    [{ sessionId: "s1", afterSeq: null, limit: 0 }, "s1", 0, 0],
  ];
  for (const { name, call } of [ipc, ws]) {
    for (const method of ["harness.turn.interrupt", "harness.turn.cancel"]) {
      for (const [params, ...expected] of cancels) {
        assert.deepEqual(await call(method, params), { status: "idle" });
        assert.deepEqual(calls(), [["cancelTurn", ...expected]], `${method} ${JSON.stringify(params)} ${name}`);
      }
    }
    for (const [params, ...expected] of reads) {
      assert.deepEqual(await call("harness.wire.read", params), { records: ["record"] });
      assert.deepEqual(calls(), [["readWire", ...expected]], `harness.wire.read ${JSON.stringify(params)} ${name}`);
    }
    assert.deepEqual(await call("harness.session.list", { sessionId: "s1" }), { sessions: ["session"] });
    assert.deepEqual(calls(), [["listSessions"]], name);
  }
});

test("harness.lease.*: a client holds and gives back only its own lease", async t => {
  const { harness, ipc, ws } = await harnessHost(t);
  const lease = await ipc.call("harness.lease.acquire", { sessionId: "s1", clientId: ws.clientId });
  const { leaseId, acquiredAt } = lease;
  assert.ok(leaseId && Date.parse(acquiredAt));
  assert.deepEqual(lease, { leaseId, sessionId: "s1", clientId: ipc.clientId, acquiredAt });
  assert.deepEqual(await ipc.call("harness.lease.acquire", { sessionId: "s1" }), lease, "one lease for each client");

  const release = (from: Client, params: object = { sessionId: "s1" }) => from.call("harness.lease.release", params);
  assert.deepEqual(await release(ws, { sessionId: "s1", clientId: ipc.clientId }), {
    released: false,
    remainingLeases: 1,
  });
  assert.equal((await ws.call("harness.lease.acquire", { sessionId: "s1" })).clientId, ws.clientId);
  assert.deepEqual(await release(ipc), { released: true, remainingLeases: 1 });
  assert.deepEqual(await release(ipc), { released: false, remainingLeases: 1 });
  assert.deepEqual(await release(ws), { released: true, remainingLeases: 0 });
  assert.deepEqual(await release(ws), { released: false, remainingLeases: 0 });

  // A number is read as text. None of these exists, so there is no lease and none to give back.
  for (const [params, id] of [
    [{ sessionId: "gone" }, "gone"],
    [{ sessionId: 5 }, "5"],
    [{ sessionId: "" }, ""],
  ] as const) {
    const unknown = ["INVALID_REQUEST", "Unknown session: " + id];
    assert.deepEqual(await ws.refused("harness.lease.acquire", params), unknown);
    assert.deepEqual(await release(ws, params), { released: false, remainingLeases: 0 });
  }

  // A live session, while it runs and after its end: the journal still has it.
  await registerAgent(ipc);
  const { sessionId } = await ipc.call("harness.session.start", { profileId: AGENT, allowUnverifiedAuth: true });
  const params = { sessionId };
  assert.equal((await ws.call("harness.lease.acquire", params)).sessionId, sessionId);
  assert.deepEqual(await release(ipc, params), { released: true, remainingLeases: 1 }, "its start gave a lease");
  await harness.closeSession(sessionId);
  assert.deepEqual(await release(ws, params), { released: false, remainingLeases: 0 });
  assert.equal((await ws.call("harness.lease.acquire", params)).sessionId, sessionId);
});

test("harness.approval.* and harness.plan.*: what reaches the manager, and the lease and the inbox after a decision", async t => {
  const { harness, ipc, ws } = await harnessHost(t);
  let approvalScope: object | undefined;
  let failure: Error | undefined;
  const plan = (status: string) => () => {
    if (failure) throw failure;
    return { planId: "p1", status, ...(approvalScope ? { approvalScope } : {}) };
  };
  const calls = answerFor(t, harness, {
    listApprovals: () => ["approval"],
    decideApproval: () => ({ approvalId: "a1" }),
    listPlans: () => ["plan"],
    approvePlan: plan("approved"),
    rejectPlan: plan("rejected"),
    revisePlan: plan("pending"),
    acquireLease: () => ({}),
  });
  // Nothing here writes to the journal, so each inbox event comes from the method itself.
  const inbox: RpcEvtFrame[] = [];
  await ipc.call("host.inbox.subscribe");
  ipc.client.onAnyEvent(ev => inbox.push(ev));
  /** Sends the request. Returns its answer, what reached the manager and how many inbox events came before the answer. */
  const outcome = async (method: string, params: object, meta?: object) => {
    inbox.length = 0;
    const answer = await ipc.call(method, params, meta);
    return { answer, calls: calls(), inbox: inbox.length };
  };

  assert.deepEqual(await outcome("harness.approval.list", { threadId: "thread-a", sessionId: "s1", later: 1 }), {
    answer: { approvals: ["approval"] },
    calls: [["listApprovals", { threadId: "thread-a", sessionId: "s1" }]],
    inbox: 0,
  });
  assert.deepEqual((await outcome("harness.approval.list", { threadId: "", sessionId: null })).calls, [
    ["listApprovals", {}],
  ]);
  const decided = { approvalId: "a1", decision: "deny" };
  assert.deepEqual(
    await outcome("harness.approval.decide", { ...decided, reason: "no", clientId: "x" }, { requestId: "r" }),
    {
      answer: { approvalId: "a1" },
      calls: [["decideApproval", { ...decided, requestId: "r", reason: "no" }]],
      inbox: 0,
    },
  );
  assert.deepEqual((await outcome("harness.approval.decide", { ...decided, reason: "", requestId: "" })).calls, [
    ["decideApproval", decided],
  ]);
  assert.deepEqual(await outcome("harness.plan.list", { sessionId: "s1", threadId: "thread-a" }), {
    answer: { plans: ["plan"] },
    calls: [["listPlans", "s1", "thread-a"]],
    inbox: 0,
  });
  assert.deepEqual((await outcome("harness.plan.list", { sessionId: null })).calls, [
    ["listPlans", undefined, undefined],
  ]);

  const noExpectations = {
    expectedRevision: undefined,
    expectedDigest: undefined,
    approvedBy: undefined,
    reason: undefined,
    sessionId: undefined,
  };
  const nulls = { expectedRevision: null, expectedDigest: null, approvedBy: null, reason: null, sessionId: "" };
  assert.deepEqual(await outcome("harness.plan.approve", { planId: "p1", ...nulls }), {
    answer: { planId: "p1", status: "approved" },
    calls: [["approvePlan", "p1", noExpectations]],
    inbox: 1,
  });
  // The lease is on the session that the host approved the plan for, not on the one of the request.
  approvalScope = { sessionId: "s9" };
  const given = { expectedRevision: 2, expectedDigest: "d", approvedBy: "alice", reason: "go", sessionId: "s1" };
  const approved = [["approvePlan", "p1", given]] as unknown[][];
  assert.deepEqual(await outcome("harness.plan.approve", { planId: "p1", ...given, clientId: "x" }), {
    answer: { planId: "p1", status: "approved", approvalScope },
    calls: [...approved, ["acquireLease", "s9", ipc.clientId]],
    inbox: 1,
  });
  await ws.call("harness.plan.approve", { planId: "p1", ...given });
  assert.deepEqual(calls(), [...approved, ["acquireLease", "s9", ws.clientId]]);

  // Only an approval takes a lease.
  for (const [reason, expected] of [
    [" no ", " no "],
    [null, undefined],
  ]) {
    assert.deepEqual(await outcome("harness.plan.reject", { planId: "p1", reason, decidedBy: "x" }), {
      answer: { planId: "p1", status: "rejected", approvalScope },
      calls: [["rejectPlan", "p1", expected]],
      inbox: 1,
    });
  }
  for (const [texts, ...expected] of [
    [{ summary: "S", title: "T" }, "S", "T"],
    [{ summary: null }, undefined, undefined],
  ]) {
    assert.deepEqual(await outcome("harness.plan.revise", { planId: "p1", steps: STEPS, ...(texts as object) }), {
      answer: { planId: "p1", status: "pending", approvalScope },
      calls: [["revisePlan", "p1", STEPS, ...expected]],
      inbox: 1,
    });
  }

  failure = new Error("Not now");
  inbox.length = 0;
  for (const method of ["harness.plan.approve", "harness.plan.reject", "harness.plan.revise"]) {
    assert.deepEqual(await ipc.refused(method, { planId: "p1", steps: STEPS }), ["SERVICE_ERROR", "Not now"], method);
  }
  assert.ok(!calls().some(([name]) => name === "acquireLease"));
  assert.equal(inbox.length, 0, "a refused decision changes nothing in the inbox");
});

test("harness.plan.approve: the client that approves holds a lease, so the session outlives its owner's connection", async t => {
  const { harness, ipc, ws } = await harnessHost(t, project => {
    seedTurn(project);
    seedPlans(project);
  });
  await registerAgent(ipc);
  const { sessionId } = await ipc.call("harness.session.start", { profileId: AGENT, allowUnverifiedAuth: true });
  const approved = await ws.call("harness.plan.approve", { planId: "p0", sessionId });
  assert.equal(approved.approvalScope.sessionId, sessionId);
  assert.deepEqual(harness.releaseLease(sessionId, ws.clientId), { released: true, remainingLeases: 1 });
  assert.deepEqual(harness.releaseLease(sessionId, ipc.clientId), { released: true, remainingLeases: 0 });
});

test("harness.events.subscribe and harness.wire.subscribe: the frames, and only those of the session asked for", async t => {
  const { harnessEventSubs, harnessWireSubs, ipc, ws } = await harnessHost(t);
  const event = (sessionId: string, turnId: string) =>
    ({ type: "text.delta", sessionId, turnId, text: "x" }) satisfies NormalizedTurnEvent;
  const record = (sessionId: string, seq: number): WireRecord => ({
    seq,
    ts: "2026-12-26T00:00:00.000Z",
    sessionId,
    turnId: null,
    direction: "in",
    packet: {},
  });
  const cases = [
    {
      method: "harness.events.subscribe",
      topic: "harness.event",
      answer: { runningTurns: [], queuedTurns: [], chatsNotSaved: null } as object,
      sessionIds: ["s1", "s3", undefined, "", null],
      subs: harnessEventSubs as Map<string, (payload: never) => void>,
      payloads: [event("s1", "t1"), event("s2", "t2")] as { sessionId: string }[],
    },
    {
      method: "harness.wire.subscribe",
      topic: "harness.wire",
      answer: {},
      sessionIds: ["s1", "s3", undefined, "", null],
      subs: harnessWireSubs as Map<string, (payload: never) => void>,
      payloads: [record("s1", 1), record("s2", 2)] as { sessionId: string }[],
    },
  ];
  for (const { method, topic, answer, sessionIds, subs, payloads } of cases) {
    for (const { name, client, call } of [ipc, ws]) {
      for (const sessionId of sessionIds) {
        const frames: RpcEvtFrame[] = [];
        const stop = client.onAnyEvent(ev => frames.push(ev));
        const { streamId, ...rest } = await call(method, { sessionId });
        assert.deepEqual(rest, answer);
        assert.equal(subs.size, 1);
        for (const payload of payloads) for (const send of subs.values()) send(payload as never);
        assert.deepEqual(await call(method.replace("subscribe", "unsubscribe"), { streamId }), { unsubscribed: true });
        const expected = payloads
          .filter(p => (typeof sessionId === "string" && sessionId ? p.sessionId === sessionId : true))
          .map(payload => ({ kind: "evt", streamId, topic, provisional: true, payload }));
        assert.deepEqual(frames, expected, `${method} ${JSON.stringify(sessionId)} ${name}`);
        assert.equal(subs.size, 0);
        stop();
      }
    }
  }
});

test("the windows of a project hear that its chats cannot be saved, with the reason, and that they can again", async t => {
  const { root, ipc, ws } = await harnessHost(t);
  const create = () => ipc.call("thread.create");
  const subscribe = (client: typeof ipc, params = {}) => client.call("harness.events.subscribe", params);
  const frames: [topic: string, streamId: string, payload: unknown][] = [];
  for (const { client } of [ipc, ws])
    client.onAnyEvent(({ topic, streamId, payload }) => void frames.push([topic, streamId, payload]));
  const streams = [await subscribe(ipc), await subscribe(ws, { sessionId: "s" })];
  assert.deepEqual(
    streams.map(s => s.chatsNotSaved),
    [null, null],
  );
  const file = path.join(root, ".adept", "threads.json");
  fs.rmSync(file);
  // A folder at this place cannot be replaced by a file.
  fs.mkdirSync(path.join(file, "x"), { recursive: true });
  t.mock.method(console, "error", () => {});
  await create();
  await create();
  // Asked over the WebSocket, whose frames may come later than an answer over the other connection.
  const { chatsNotSaved } = await subscribe(ws);
  assert.match(chatsNotSaved, /threads\.json/);
  const heard = (notSaved: string | null) => streams.map(s => ["chats.saving", s.streamId, { notSaved }]);
  assert.deepEqual(frames.splice(0), heard(chatsNotSaved));
  fs.rmSync(file, { recursive: true });
  await create();
  assert.equal((await subscribe(ws)).chatsNotSaved, null);
  assert.deepEqual(
    frames.filter(([, id]) => streams.some(s => s.streamId === id)),
    heard(null),
  );
});
