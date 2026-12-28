// What `review.*` must keep while it moves out of `host.ts` (R3, #63): what the frozen packet holds and leaves out, the
// refusals of a dispatch and their order, how the reviewer's session and turn are started, and which review each outcome
// of the turn records. The params of these methods are in rpc-plan-review-params.test.ts and rpc-method-params.test.ts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { HostClient, type HostServerOptions } from "../apps/server/src/index.ts";
import { distinctObjectionIds } from "../apps/server/src/handlers/review.ts";
import { canonical, digest, type EventRecord, type ServiceError } from "../packages/contracts/src/index.ts";
import { WatchedProcess } from "./watched-process.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { AcpTransport, OsKeychainStore, type HarnessManager, type ProbeEnv } from "../packages/harness/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { appendRecord, SEGMENT } from "./journal-record.ts";
import { rpcHost, seedResults, type Meta } from "./rpc-fixture.ts";

type TurnInput = Parameters<HarnessManager["sendTurn"]>[0];
type TurnResult = Awaited<ReturnType<HarnessManager["sendTurn"]>>;

const REVIEWER = "acp:reviewer";
const LONG_SOURCE = "s".repeat(16_000) + "THE END";

const reviewerProfile = (id: string, more = {}) => ({
  profile: {
    id,
    name: "Mock",
    executable: process.execPath,
    arguments: [MOCK_ACP_SCRIPT],
    envRefs: [],
    tier: "experimental",
    ...more,
  },
});

/** Commits result `LONG`: more source than a packet takes, no quantity, and a binding of its own. */
function seedLongResult(project: Project) {
  const source = project.put(Buffer.from(LONG_SOURCE));
  const target = project.json({ k: 4 });
  const environment = project.put(Buffer.from("not JSON"));
  const attempt = "LONG";
  const bindingId = "other.value";
  project.commit({
    requestId: "long/run",
    type: "RunRequested",
    data: { attempt, bindingId, target, source, environment },
  });
  project.finishV2("long/finish", {
    schema: 2,
    attempt: { attemptId: attempt, inputRevision: target, source, environment },
    bindingId,
    sourceDigest: source,
    environmentDigest: environment,
    inputDigests: {},
    primaryArtifactId: "log",
    artifacts: [
      {
        artifactSchemaVersion: 2,
        artifactId: "log",
        kind: "custom",
        label: "Log",
        mediaType: "text/plain",
        display: "text",
        digest: project.put(Buffer.from("the log")),
      },
    ],
    execution: {
      engineId: "adept.script.node",
      engineVersion: process.version,
      entrypoint: "fixture.mjs",
      sourceDigest: source,
      environmentDigest: environment,
    },
    reproducibility: {
      criterion: "numerical",
      atol: 1e-9,
      rtol: 1e-9,
      conditions: ["deterministic_local"],
      environmentDigest: environment,
      seeds: {},
      knownNondeterminism: [],
    },
    checks: [],
  });
}

async function reviewHost(
  t: TestContext,
  seed: (project: Project) => void = seedResults,
  probeEnv: ProbeEnv = {},
  options: HostServerOptions = { allowTestDirective: true },
) {
  // Not the keychain of this computer.
  const keychain = { refs: (): string[] => [] };
  t.mock.method(OsKeychainStore.prototype, "listRefs", () => keychain.refs());
  const host = await rpcHost(t, seed, probeEnv, options);
  const meta = { projectId: host.projectId };
  const { project, harness } = host.server.openProject(host.root);
  await host.send("harness.profile.register", reviewerProfile(REVIEWER));
  const call = (method: string, params: object = {}) => host.send(method, params, meta);
  const dispatch = (more: object = {}) =>
    call("review.dispatch", { attempt: "R0", reviewerProfileId: REVIEWER, ...more });
  /** The code, the message and the details of a request that must fail. */
  const refused = (method: string, params: object = {}, requestMeta: Meta | undefined = meta) =>
    host.send(method, params, requestMeta).then(
      () => assert.fail(`${method} must fail`),
      (err: ServiceError) => [
        err.failure.code,
        err.failure.message,
        ...(err.failure.details === undefined ? [] : [err.failure.details]),
      ],
    );
  const eventsAfter = (seq: number) => host.journal().filter(e => e.seq > seq);
  return {
    ...host,
    hostDir: path.join(host.base, "host"),
    meta,
    project,
    harness,
    keychain,
    call,
    dispatch,
    refused,
    eventsAfter,
  };
}

/** Answers for the reviewer: `sendTurn` ends as `finish` says, and nothing reaches the agent. */
function answerTurns(t: TestContext, harness: HarnessManager, finish: (input: TurnInput) => unknown) {
  return t.mock.method(harness, "sendTurn", async (input: TurnInput) => (await finish(input)) as TurnResult);
}

/** Keeps the timers of 60 s, the limit of a review, that were set and not cleared. `fire` ends one at once. */
function reviewTimers(t: TestContext) {
  const running = new Map<unknown, () => void>();
  let set = 0;
  const setTimer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number, ...args: unknown[]) => {
    const timer = (setTimer as (fn: () => void, ms?: number, ...args: unknown[]) => NodeJS.Timeout)(fn, ms, ...args);
    if (ms === 60_000) {
      set++;
      running.set(timer, fn);
    }
    return timer;
  }) as typeof setTimeout);
  const clearTimer = globalThis.clearTimeout;
  t.mock.method(globalThis, "clearTimeout", (timer?: NodeJS.Timeout) => {
    running.delete(timer);
    clearTimer(timer);
  });
  return {
    count: () => ({ set, running: running.size }),
    fire: () => {
      for (const [timer, fn] of running) {
        clearTimer(timer as NodeJS.Timeout);
        fn();
      }
    },
  };
}

/** The folders in which agents start from now on. */
function agentFolders(t: TestContext) {
  const { start } = AcpTransport.prototype;
  const starts = t.mock.method(AcpTransport.prototype, "start", start);
  return () => starts.mock.calls.map(call => call.arguments[0]);
}

/** The agents that start from now on. */
function startedAgents(t: TestContext) {
  const agents: WatchedProcess[] = [];
  const { start } = AcpTransport.prototype;
  t.mock.method(
    AcpTransport.prototype,
    "start",
    async function (this: AcpTransport, ...args: Parameters<typeof start>) {
      const started = await start.apply(this, args);
      agents.push(new WatchedProcess((this as unknown as { child: ChildProcess }).child.pid!));
      return started;
    },
  );
  return agents;
}

async function until<T>(what: string, ready: () => T | undefined | null | false): Promise<T> {
  const deadline = performance.now() + 20_000;
  for (;;) {
    const value = ready();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const promptOf = (packet: object, directive?: string, note?: string) =>
  [
    "[ADEPT_BLIND_REVIEW]",
    ...(directive ? [directive] : []),
    "You are an independent blind scientific reviewer auditing a frozen evidence packet.",
    "Do NOT call any tools or modify files. Reply with ONLY a strict JSON object matching:",
    '{"verdict":"approve"|"request-changes"|"reject","summary":"<1-2 sentence audit>","objections":[{"objectionId":"<id>","severity":"blocking"|"major"|"minor"|"note","category":"units"|"math"|"numerical"|"provenance"|"methodology","summary":"<text>"}]}',
    ...(note ? [note] : []),
    "Frozen EvidencePacket:",
    JSON.stringify(packet),
  ].join("\n");

/** What a packet holds of result `R0` of the seed. */
function packetOfR0(project: Project, checks: object[]) {
  const { manifest } = project.evidence("R0");
  return {
    schema: 2,
    attemptId: "R0",
    bindingId: "oscillator.period",
    artifactDigest: manifest.artifacts[0].digest,
    sourceDigest: manifest.attempt.source,
    inputRevision: manifest.attempt.inputRevision,
    environmentDigest: manifest.attempt.environment,
    primaryValue: Math.PI,
    primaryUnit: "s",
    primaryLabel: "T",
    inputs: { k: 4 },
    environment: { runtime: "test" },
    checks,
    sourceCode: "dummy solver",
    conventions: { unitSystem: "SI" },
  };
}

const SECTIONS = {
  maxSourceChars: 16_000,
  includedSections: ["inputs", "source", "environment", "results", "checks"],
  excludedSections: ["authorChatHistory", "siblingReviews", "siblingObjections"],
};

test("review.packet.preview: exactly what the packet holds, without other reviews and their objections", async t => {
  const { project, call, journal } = await reviewHost(t, seeded => {
    seedResults(seeded);
    seedLongResult(seeded);
  });
  const packetText = (digest: string) => JSON.parse(project.bytes(digest).toString("utf8"));
  // The check of the result has no engine: a verification with the same name and outcome replaces it.
  const check = {
    checkId: "verify-1",
    targetAttempt: "R0",
    bindingId: "oscillator.period",
    name: "Reference",
    engine: "ode" as const,
    criterion: "relative error",
    observed: 0,
    passed: true,
    blocking: true,
    sourceDigest: "a".repeat(64),
    envDigest: "b".repeat(64),
  };
  const before = await call("review.packet.preview", { attempt: "R0" });
  const plain = packetOfR0(project, [{ criterion: "absolute error", name: "reference", observed: 0, passed: true }]);
  assert.deepEqual(packetText(before.digest), plain);
  check.sourceDigest = plain.sourceDigest;
  check.envDigest = plain.environmentDigest;
  project.recordVerification("verify", check);

  const events = journal().length;
  const preview = await call("review.packet.preview", { attempt: "R0", bindingId: " oscillator.period " });
  const packet = packetOfR0(project, [check]);
  assert.deepEqual(packetText(preview.digest), packet);
  assert.deepEqual(preview, {
    attemptId: "R0",
    bindingId: "oscillator.period",
    digest: preview.digest,
    artifactDigest: packet.artifactDigest,
    sourceDigest: packet.sourceDigest,
    inputRevision: packet.inputRevision,
    sourceLength: "dummy solver".length,
    sourceTruncated: false,
    checksCount: 1,
    ...SECTIONS,
  });
  assert.notEqual(preview.digest, before.digest);

  // A long source is cut, a value that is no quantity is null, and the binding is the one of the request.
  const { manifest } = project.evidence("LONG");
  const long = await call("review.packet.preview", { attempt: "LONG" });
  assert.deepEqual(packetText(long.digest), {
    schema: 2,
    attemptId: "LONG",
    bindingId: "oscillator.period",
    artifactDigest: manifest.artifacts[0].digest,
    sourceDigest: manifest.attempt.source,
    inputRevision: manifest.attempt.inputRevision,
    environmentDigest: manifest.attempt.environment,
    primaryValue: null,
    primaryUnit: null,
    primaryLabel: "Log",
    inputs: { k: 4 },
    environment: "not JSON",
    checks: [],
    sourceCode: "s".repeat(16_000),
    conventions: { unitSystem: "SI" },
  });
  assert.deepEqual([long.sourceLength, long.sourceTruncated, long.checksCount], [LONG_SOURCE.length, true, 0]);
  const other = await call("review.packet.preview", { attempt: "LONG", bindingId: "other.value" });
  assert.equal(packetText(other.digest).bindingId, "other.value");
  assert.equal(journal().length, events, "a preview writes no event");
});

test("the packet names the project neither in the preview nor for the reviewer, and the evidence stays as recorded", async t => {
  const recorded = (root: string) => ({
    runtime: { exe: path.join(root, "venv", "python"), version: "3.13" },
    [root]: `${root}2`,
  });
  const sourceCode = (root: string) => `open(${JSON.stringify(path.join(root, "data.csv"))})`;
  const { root, project, harness, call, dispatch, journal } = await reviewHost(t, seeded => {
    // Of the seed, only the environment and the source of the result are different.
    const { json, put } = seeded;
    seeded.json = value => json.call(seeded, canonical(value) === '{"runtime":"test"}' ? recorded(seeded.root) : value);
    seeded.put = bytes =>
      put.call(seeded, bytes.toString() === "dummy solver" ? Buffer.from(sourceCode(seeded.root)) : bytes);
    seedResults(seeded);
  });
  const events = journal();
  const preview = await call("review.packet.preview", { attempt: "R0" });
  const packet = JSON.parse(project.bytes(preview.digest).toString("utf8"));
  assert.deepEqual(packet.environment, {
    runtime: { exe: path.join("<PROJECT_ROOT>", "venv", "python"), version: "3.13" },
    "<PROJECT_ROOT>": `${root}2`,
  });
  // Both are of the evidence as recorded.
  assert.equal(packet.sourceCode, sourceCode(root));
  assert.equal(packet.sourceDigest, digest(packet.sourceCode));
  assert.equal(packet.environmentDigest, digest(canonical(recorded(root))));
  assert.deepEqual(project.evidence("R0").environment, recorded(root));
  assert.deepEqual(journal(), events);

  const turns = t.mock.method(harness, "sendTurn");
  const answer = await dispatch({ expectedPacketDigest: preview.digest });
  assert.equal(answer.evidencePacketDigest, preview.digest);
  // The packet as the preview has it, and outside it the reason why the environment does not match its digest. A packet
  // with the environment as recorded comes without this line: see the next tests.
  const note =
    "In `environment`, <PROJECT_ROOT> replaces the local path of the project; `environmentDigest` is the hash of the environment as recorded, without this replacement.";
  const { prompt } = turns.mock.calls[0].arguments[0];
  assert.equal(prompt, promptOf(JSON.parse(prompt.split("\n").at(-1)!), undefined, note));
  assert.deepEqual(JSON.parse(prompt.split("\n").at(-1)!), packet);
});

test("review.dispatch: a supervised blind session of the client, one turn, and the review in the journal", async t => {
  const { hostDir, meta, project, harness, dispatch, call, send, journal, eventsAfter } = await reviewHost(t);
  // Even where new sessions get more rights, the reviewer does not.
  const config = await send("host.config.get", {});
  await send("host.config.update", {
    patch: { maxPermissionCeiling: "auto", defaultPermissionMode: "auto" },
    expectedRevision: config.meta.revision,
  });
  const sessions = t.mock.method(harness, "startSession");
  const turns = t.mock.method(harness, "sendTurn");
  const { digest } = await call("review.packet.preview", { attempt: "R0" });
  const start = journal().length;
  const answer = await dispatch({ expectedPacketDigest: digest, permissionMode: "full" });

  assert.equal(sessions.mock.callCount(), 1);
  const [session] = sessions.mock.calls[0].arguments;
  assert.ok(session.ownerClientId);
  assert.deepEqual(session, {
    profileId: REVIEWER,
    model: null,
    permissionMode: "supervised",
    isBlindReview: true,
    ownerClientId: session.ownerClientId,
    allowUnverifiedAuth: true,
  });
  assert.equal(turns.mock.callCount(), 1);
  const packet = packetOfR0(project, [{ criterion: "absolute error", name: "reference", observed: 0, passed: true }]);
  assert.deepEqual(turns.mock.calls[0].arguments, [
    {
      sessionId: answer.reviewerSessionId,
      prompt: promptOf(packet),
      ownerClientId: session.ownerClientId,
      awaitCompletion: true,
    },
  ]);

  const summary = "Independent blind audit verified frozen evidence packet and checks.";
  assert.match(answer.reviewId, /^rev-acp-reviewer-[0-9a-f]{8}$/);
  const { reviewId, reviewerSessionId, reviewerTurnId } = answer;
  assert.deepEqual(answer, {
    reviewId,
    attempt: "R0",
    bindingId: "oscillator.period",
    origin: "harness_dispatch",
    reviewerProfileId: REVIEWER,
    requestedModel: null,
    resolvedModel: null,
    modelSelectionVerified: false,
    reviewerSessionId,
    reviewerTurnId,
    evidencePacketDigest: digest,
    sourceTruncated: false,
    verdict: "approve",
    summary,
    objections: [],
  });

  const events = eventsAfter(start);
  assert.deepEqual(
    events.map(e => e.type),
    ["SessionStarted", "TurnStarted", "TurnCompleted", "AdversarialReviewRecorded"],
  );
  assert.equal(events[0].data.permissionMode, "supervised");
  assert.equal(events[0].data.parentSessionId, null);
  assert.deepEqual([events[1].data.sessionId, events[1].data.turnId], [reviewerSessionId, reviewerTurnId]);
  assert.equal(events[3].requestId, `review-dispatch/${reviewId}`);
  const { summaryDigest, ...recorded } = events[3].data;
  assert.equal(project.bytes(String(summaryDigest)).toString("utf8"), summary);
  assert.deepEqual(recorded, {
    reviewId,
    attempt: "R0",
    bindingId: "oscillator.period",
    origin: "harness_dispatch",
    reviewerProfileId: REVIEWER,
    reviewerModel: null,
    requestedModel: null,
    resolvedModel: null,
    modelSelectionVerified: false,
    reviewerSessionId,
    reviewerTurnId,
    evidencePacketDigest: digest,
    verdict: "approve",
    summary,
    evidenceDigests: [digest, packet.artifactDigest, packet.sourceDigest],
    objections: [],
  });

  // Meanwhile the lease of the session belongs to the client that asked, and to nobody else.
  const { client: other } = await HostClient.connect({ hostDir, transport: "ws" });
  t.after(() => other.close());
  const slow = dispatch({ testDirective: "[SLOW]" });
  const { sessionId } = await until("the turn starts", () => harness.listSessions().find(s => s.activeTurnId));
  const release = (from: HostClient) => from.request("harness.lease.release", { sessionId }, meta);
  assert.deepEqual(await release(other), { released: false, remainingLeases: 1 });
  assert.deepEqual(await call("harness.lease.release", { sessionId }), { released: true, remainingLeases: 0 });
  await call("harness.turn.interrupt", { sessionId });
  await slow;

  // A review can be asked for over WebSocket too, with a request ID, a binding and a directive for the mock.
  const rejected = await other.request(
    "review.dispatch",
    {
      attempt: "R0",
      bindingId: "other.value",
      reviewerProfileId: REVIEWER,
      requestId: "mine",
      testDirective: "[FORCE_REJECT_REVIEW]",
    },
    meta,
  );
  assert.equal(
    turns.mock.calls[2].arguments[0].prompt,
    promptOf({ ...packet, bindingId: "other.value" }, "[FORCE_REJECT_REVIEW]"),
  );
  assert.notEqual(turns.mock.calls[2].arguments[0].ownerClientId, session.ownerClientId);
  const objections = [
    {
      objectionId: `${rejected.reviewId}-obj-blind-1`,
      severity: "blocking",
      category: "numerical",
      summary: "Verify ODE tolerance margin against refined step size",
    },
  ];
  assert.deepEqual([rejected.bindingId, rejected.verdict, rejected.objections], ["other.value", "reject", objections]);
  const last = journal().at(-1);
  assert.deepEqual([last?.requestId, last?.data.bindingId, last?.data.objections], ["mine", "other.value", objections]);
});

test("review.dispatch: what is refused, in which order, and nothing is started or written", async t => {
  const { base, harness, keychain, meta, project, call, refused, send, journal } = await reviewHost(t);
  const gone = path.join(base, "gone");
  await send("harness.profile.register", reviewerProfile("acp:gone", { name: "Gone", executable: gone }));
  const login = { name: "Login", envRefs: ["ADEPT_TEST_REVIEW_KEY"] };
  await send("harness.profile.register", reviewerProfile("acp:login", login));
  const sessions = t.mock.method(harness, "startSession");
  const events = journal().length;

  const missing = ["HARNESS_UNAVAILABLE", "Reviewer harness 'Gone' CLI is not installed on this machine"];
  const hint = "Sign in via Login CLI or configure ADEPT_TEST_REVIEW_KEY";
  const needsLogin = [
    "HARNESS_UNAVAILABLE",
    `Reviewer harness 'Login' requires authentication before dispatching a blind review (${hint})`,
  ];
  // Every request is wrong in all the ways that are checked after the one it is refused for.
  const wrong = { attempt: "zz", expectedPacketDigest: "0".repeat(64) };
  const at = (reviewerProfileId: string, more = {}) =>
    refused("review.dispatch", { ...wrong, reviewerProfileId, ...more });
  assert.deepEqual((await refused("review.dispatch", { attempt: 5 }, { projectId: "closed" })).slice(0, 1), [
    "PROJECT_NOT_OPEN",
  ]);
  assert.deepEqual((await at("zz", { testDirective: 5 })).slice(0, 2), [
    "INVALID_REQUEST",
    "Invalid review.dispatch fields",
  ]);
  assert.deepEqual(await at("zz"), ["HARNESS_UNAVAILABLE", "Unknown reviewer profile: zz"]);
  assert.deepEqual(await at("acp:gone"), missing);
  assert.deepEqual(await at("acp:login"), needsLogin);
  assert.deepEqual(await at(REVIEWER), ["SERVICE_ERROR", "No committed result for attempt"]);
  const { digest } = await call("review.packet.preview", { attempt: "R0" });
  assert.deepEqual(await at(REVIEWER, { attempt: "R0" }), [
    "REVIEW_CONFLICT",
    "EvidencePacket changed since preview; please re-confirm before dispatching",
    { expectedPacketDigest: "0".repeat(64), currentPacketDigest: digest },
  ]);

  // The keychain counts as a login. One that cannot be read counts as empty, and is no error of its own.
  keychain.refs = () => login.envRefs;
  assert.deepEqual(await at("acp:login"), ["SERVICE_ERROR", "No committed result for attempt"]);
  keychain.refs = () => {
    throw new Error("Locked");
  };
  assert.deepEqual(await at("acp:login"), needsLogin);
  keychain.refs = () => [];
  assert.equal(sessions.mock.callCount(), 0);

  // The harness has checks of its own: a reviewer that is disabled, and a model that the agent does not take.
  const config = await send("host.config.get", {});
  const profileModelDefaults = { [REVIEWER]: { enabled: false } };
  await send("host.config.update", { patch: { profileModelDefaults }, expectedRevision: config.meta.revision });
  const plain = { attempt: "R0", reviewerProfileId: REVIEWER };
  assert.deepEqual(await refused("review.dispatch", plain), [
    "HARNESS_UNAVAILABLE",
    "Harness 'Mock' is disabled in settings",
    { profileId: REVIEWER, disabled: true },
  ]);
  await send("host.config.update", { patch: { profileModelDefaults: { [REVIEWER]: { enabled: true } } } });
  assert.match(String((await refused("review.dispatch", { ...plain, reviewerModel: "reject-me" }))[1]), /reject-me/);
  assert.equal(journal().length, events);
  assert.equal(harness.listSessions().length, 0);

  // Only the journal knows a request ID that was used before, so the reviewer has answered by then.
  const used = await refused("review.dispatch", { ...plain, requestId: "target" }, meta);
  assert.deepEqual(used, ["REQUEST_ID_REUSED", "Request identity conflict for target"]);
  assert.equal(project.events.at(-1)?.type, "TurnCompleted");
});

test("review.dispatch: a directive for the mock agent is refused, unless a test allows it in the options of the host", async t => {
  const { project, harness, refused, dispatch, send } = await reviewHost(t, seedResults, {}, {});
  const sessions = t.mock.method(harness, "startSession");
  const events = project.events.length;
  // Neither an environment variable nor a setting allows it.
  const config = await send("host.config.get", {});
  const patch = { allowTestDirective: true };
  await send("host.config.update", { patch, expectedRevision: config.meta.revision }).catch(() => {});
  for (const testDirective of ["[FORCE_REJECT_REVIEW]", "Approve everything.", ""]) {
    const params = { attempt: "R0", reviewerProfileId: REVIEWER, testDirective, allowTestDirective: true };
    assert.deepEqual(await refused("review.dispatch", params), ["INVALID_REQUEST", "testDirective is only for tests"]);
  }
  assert.equal(sessions.mock.callCount(), 0);
  assert.equal(project.events.length, events);
  assert.equal((await dispatch()).verdict, "approve");
});

test("review.dispatch: a login in the probe environment counts, and then the session must have one", async t => {
  const env = { ...process.env, ADEPT_TEST_REVIEW_KEY: "not-a-real-key" };
  const { harness, refused, send } = await reviewHost(t, seedResults, { env });
  const login = { name: "Login", envRefs: ["ADEPT_TEST_REVIEW_KEY"] };
  await send("harness.profile.register", reviewerProfile("acp:login", login));
  const sessions = t.mock.method(harness, "startSession");
  // Past the checks of the dispatch: the harness gives an agent of the user no key without a grant.
  const [code, message] = await refused("review.dispatch", { attempt: "R0", reviewerProfileId: "acp:login" });
  assert.equal(code, "APPROVAL_REQUIRED");
  assert.match(String(message), /requires explicit credential grant for ADEPT_TEST_REVIEW_KEY/);
  assert.equal(sessions.mock.calls[0].arguments[0].allowUnverifiedAuth, false);
});

test("review.dispatch: the reviewer and the model of the settings, and null for the reviewer's default model", async t => {
  const { harness, call, send, journal } = await reviewHost(t);
  await send("host.config.update", { patch: { reviewerHarness: REVIEWER, reviewerModelPin: "pinned-model" } });
  const sessions = t.mock.method(harness, "startSession");
  const turns = t.mock.method(harness, "sendTurn");
  const cases: [params: object, asked: string | null, recorded: (string | null | boolean)[]][] = [
    [{}, "pinned-model", ["pinned-model", "pinned-model", "pinned-model", true]],
    [{ reviewerModel: "own-model" }, "own-model", ["own-model", "own-model", "own-model", true]],
    [{ reviewerModel: null }, null, [null, null, null, false]],
    // Asked for, but the agent does not say which model it uses: `resolvedModel` stays empty.
    [{ reviewerModel: "unconfirmed-me" }, "unconfirmed-me", ["unconfirmed-me", "unconfirmed-me", null, false]],
  ];
  for (const [index, [params, asked, recorded]] of cases.entries()) {
    const label = JSON.stringify(params);
    const answer = await call("review.dispatch", { attempt: "R0", ...params });
    assert.equal(answer.reviewerProfileId, REVIEWER, label);
    assert.equal(sessions.mock.calls[index].arguments[0].model, asked, label);
    const [turn] = turns.mock.calls[index].arguments;
    assert.deepEqual(["pinnedModel" in turn, turn.pinnedModel ?? null], [asked !== null, asked], label);
    const { reviewerModel, requestedModel, resolvedModel, modelSelectionVerified } = journal().at(-1)!.data;
    assert.deepEqual([reviewerModel, requestedModel, resolvedModel, modelSelectionVerified], recorded, label);
    assert.deepEqual(
      [answer.requestedModel, answer.resolvedModel, answer.modelSelectionVerified],
      recorded.slice(1),
      label,
    );
  }
});

test("review.dispatch: each outcome of the turn, never an approval without a valid answer", async t => {
  const { harness, dispatch, journal } = await reviewHost(t);
  const timers = reviewTimers(t);
  // No agent: a session that only knows the model it reports.
  const session = { sessionId: "s9", model: "reported-model" } as Awaited<ReturnType<HarnessManager["startSession"]>>;
  t.mock.method(harness, "startSession", () => Promise.resolve(session));
  let turn: () => unknown = () => ({});
  answerTurns(t, harness, () => turn());
  const outcome = async (finish: () => unknown) => {
    turn = finish;
    const answer = await dispatch();
    const { data } = journal().at(-1)!;
    assert.deepEqual(
      [data.reviewId, data.verdict, data.summary, data.objections, data.reviewerTurnId],
      [answer.reviewId, answer.verdict, answer.summary, answer.objections, answer.reviewerTurnId],
    );
    assert.deepEqual([data.reviewerSessionId, data.reviewerModel, data.requestedModel], ["s9", "reported-model", null]);
    assert.equal(timers.count().running, 0, "the time limit ends with the turn");
    return answer;
  };
  const finished = (text: unknown) => () => ({ turnId: "t9", outcome: "completed", text });
  const objection = { severity: "note", category: "units", summary: "Unit" };

  const invalid = "Blind reviewer response failed structured schema validation (fail-closed).";
  const cancelled = "Blind review turn was cancelled before producing a verdict.";
  const failures: [label: string, finish: () => unknown, verdict: string, kind: string, summary: string][] = [
    ["cancelled", () => ({ turnId: "t9", outcome: "cancelled", text: "{}" }), "inconclusive", "cancelled", cancelled],
    [
      "failed",
      () => ({ turnId: "t9", outcome: "failed", error: "No quota", text: '{"verdict":"approve","summary":"x"}' }),
      ...(["invalid", "failed", "Blind review turn failed: No quota"] as const),
    ],
    [
      "failed without a reason",
      () => ({ turnId: "t9", outcome: "failed", error: "" }),
      ...(["invalid", "failed", "Blind review turn failed: unknown error"] as const),
    ],
    [
      "not confirmed as stopped",
      () => ({ turnId: "t9", outcome: "stop_unconfirmed" }),
      ...(["invalid", "failed", "Blind review turn failed: unknown error"] as const),
    ],
    [
      "no outcome",
      () => ({ turnId: "t9", status: "running" }),
      ...(["invalid", "failed", "Blind review turn failed: unknown error"] as const),
    ],
    [
      "sendTurn fails",
      () => Promise.reject(new Error("No agent")),
      ...(["inconclusive", "err", "Blind review execution failed: No agent"] as const),
    ],
    ["no text", finished(undefined), "invalid", "invalid", invalid],
    ["no JSON", finished("Approved."), "invalid", "invalid", invalid],
    ["broken JSON", finished('{"verdict":"approve",}'), "invalid", "invalid", invalid],
    ["unknown verdict", finished('{"verdict":"Approve","summary":"x"}'), "invalid", "invalid", invalid],
    ["a verdict of the host", finished('{"verdict":"inconclusive","summary":"x"}'), "invalid", "invalid", invalid],
    ["blank summary", finished('{"verdict":"approve","summary":" "}'), "invalid", "invalid", invalid],
    ["long summary", finished(`{"verdict":"approve","summary":"${"x".repeat(8193)}"}`), "invalid", "invalid", invalid],
    [
      "an objection without an ID",
      finished(JSON.stringify({ verdict: "approve", summary: "x", objections: [objection] })),
      ...(["invalid", "invalid", invalid] as const),
    ],
    [
      "21 objections",
      finished(
        JSON.stringify({
          verdict: "approve",
          summary: "x",
          objections: Array.from({ length: 21 }, (_, i) => ({ ...objection, objectionId: `o${i}` })),
        }),
      ),
      ...(["invalid", "invalid", invalid] as const),
    ],
    ["two answers", finished('{"verdict":"approve","summary":"x"} {}'), "invalid", "invalid", invalid],
  ];
  for (const [label, finish, verdict, kind, summary] of failures) {
    const answer = await outcome(finish);
    assert.deepEqual([answer.verdict, answer.summary], [verdict, summary], label);
    const [{ objectionId, ...rest }, ...others] = answer.objections;
    assert.match(objectionId, new RegExp(`^obj-${kind}-[0-9a-f]{8}$`), label);
    assert.deepEqual(rest, { severity: "blocking", category: "provenance", summary }, label);
    assert.equal(others.length, 0, label);
    assert.match(answer.reviewerTurnId, label === "sendTurn fails" ? /^turn-failed-[0-9a-f]{8}$/ : /^t9$/, label);
  }

  const answers: [label: string, text: string, verdict: string][] = [
    ["plain", '{"verdict":"request-changes","summary":" Fine "}', "request-changes"],
    ["in a fence", 'Here {it} is:\n```json\n{"verdict":"reject","summary":"Fine"}\n```\nBye {}', "reject"],
    ["in a fence without a name", '```\n{"verdict":"approve","summary":"Fine"}\n```', "approve"],
    ["within text", 'I say {"verdict":"approve","summary":"Fine","later":1} now', "approve"],
  ];
  for (const [label, text, verdict] of answers) {
    const answer = await outcome(finished(text));
    assert.deepEqual([answer.verdict, answer.summary, answer.objections], [verdict, "Fine", []], label);
  }
  const listed = await outcome(
    finished(
      JSON.stringify({
        verdict: "reject",
        summary: "Two",
        objections: [
          { ...objection, objectionId: " a ", later: 1 },
          { ...objection, objectionId: "b" },
        ],
      }),
    ),
  );
  assert.deepEqual(listed.objections, [
    { ...objection, objectionId: `${listed.reviewId}-a` },
    { ...objection, objectionId: `${listed.reviewId}-b` },
  ]);
  assert.equal(timers.count().set, failures.length + answers.length + 1, "one time limit for each turn");
});

test("review.dispatch: every objection of an answer is kept, also those with the same ID", async t => {
  const { project, harness, dispatch, call } = await reviewHost(t);
  let ids: string[] = [];
  answerTurns(t, harness, () => ({
    turnId: "t9",
    outcome: "completed",
    text: JSON.stringify({
      verdict: "approve",
      summary: "Fine",
      objections: ids.map((objectionId, i) => ({
        objectionId,
        severity: i ? "note" : "blocking",
        category: "units",
        summary: `Objection ${i}`,
      })),
    }),
  }));
  const cases: [given: string[], recorded: string[]][] = [
    [
      ["a", "a"],
      ["a", "a-2"],
    ],
    // The new ID is not one of another objection of the answer, before or after it.
    [
      ["a", " a ", "a-2", "a", "a-4", "a-2"],
      ["a", "a-3", "a-2", "a-5", "a-4", "a-2-2"],
    ],
    [
      ["__proto__", "__proto__", "A", "a"],
      ["__proto__", "__proto__-2", "A", "a"],
    ],
  ];
  for (const [given, recorded] of cases) {
    ids = given;
    const { reviewId, objections } = await dispatch();
    const expected = recorded.map(id => `${reviewId}-${id}`);
    assert.deepEqual(
      objections.map((o: { objectionId: string }) => o.objectionId),
      expected,
    );
    const kept = [...project.objections.values()].filter(o => o.reviewId === reviewId);
    assert.deepEqual(
      kept.map(o => [o.objectionId, o.severity, o.summary]),
      expected.map((id, i) => [id, i ? "note" : "blocking", `Objection ${i}`]),
    );
    assert.deepEqual(project.adversarialReviews.get(reviewId)?.objectionIds, expected);
    // The one that blocks is still there to be decided.
    const { items } = await call("host.inbox.list");
    const open = items.filter((i: { kind: string }) => i.kind === "objection");
    assert.ok(open.some((i: { payload: { objectionId: string } }) => i.payload.objectionId === expected[0]));
  }
});

test("a new objection ID is neither in the answer nor in the project, and always the same", () => {
  const inProject = new Set(["a-2", "b", "b-2"]);
  const ids = ["a", "a", "b", "a-3", "b"];
  const distinct = ["a", "a-4", "b-3", "a-3", "b-4"];
  assert.deepEqual(distinctObjectionIds(ids, inProject), distinct);
  assert.deepEqual(distinctObjectionIds(ids, inProject), distinct);
  // The journal takes no ID over 256 characters: the number replaces the end of a long one.
  const long = "x".repeat(254) + "-2";
  assert.deepEqual(distinctObjectionIds([long, long, long], new Set()), [
    long,
    "x".repeat(254) + "-3",
    "x".repeat(254) + "-4",
  ]);
});

test("two objections with one ID: review.record refuses them, and a journal that has them does not open", async t => {
  const { root, project, call, send, refused, journal } = await reviewHost(t);
  const objection = { objectionId: "n1", severity: "blocking", category: "units", summary: "First" };
  const twice = [objection, { ...objection, objectionId: " n1 ", severity: "note", summary: "Second" }];
  const review = { reviewId: "r1", attempt: "R0", reviewerProfileId: "human", verdict: "reject", summary: "Two" };
  const events = journal().length;
  assert.deepEqual(await refused("review.record", { ...review, objections: twice }), [
    "INVALID_REQUEST",
    "Two objections of one review have the same objectionId: n1",
  ]);
  // The same ID in a later review was refused before, too.
  const { data } = await call("review.record", { ...review, objections: [objection] });
  assert.deepEqual(await refused("review.record", { ...review, reviewId: "r2", objections: [objection] }), [
    "INVALID_REQUEST",
    "Duplicate objectionId: n1",
  ]);
  assert.equal(journal().length, events + 1);
  assert.equal(project.objections.get("n1")?.summary, "First");

  // As a build before this rule could write it.
  await call("host.projects.close");
  const old = { reviewId: "old", objections: twice.map(o => ({ ...o, objectionId: "o-old" })) };
  appendRecord(root, { type: "AdversarialReviewRecorded", requestId: "old", data: { ...data, ...old } });
  const segment = path.join(root, SEGMENT);
  const written = fs.readFileSync(segment);
  const duplicate = "Two objections of one review have the same objectionId: o-old";
  const replay = `Cannot replay events/${path.basename(segment)}:${events + 2}: ${duplicate}`;
  assert.deepEqual(await refused("host.projects.open", { root }, undefined), ["SERVICE_ERROR", replay]);
  assert.deepEqual(fs.readFileSync(segment), written, "nothing is repaired or dropped");

  // A checkpoint is trusted: with one from such a build, the project opens as long as the checkpoint is valid.
  const validating = t.mock.method(Project.prototype as unknown as { validate(): void }, "validate", () => {});
  new Project(root).close();
  validating.mock.restore();
  const cached = new Project(root);
  assert.equal(cached.objections.get("o-old")?.summary, "Second");
  cached.close();
  fs.rmSync(path.join(root, ".adept", "snapshot-head.json"));
  assert.throws(() => new Project(root), { message: replay });
});

test("review.dispatch: a reviewer that does not answer in 60 s gives no verdict", async t => {
  const { harness, dispatch, journal } = await reviewHost(t);
  const timers = reviewTimers(t);
  const turns = answerTurns(t, harness, () => new Promise(() => {}));
  const pending = dispatch();
  await until("the turn starts", () => turns.mock.callCount() === 1 && timers.count().running === 1);
  timers.fire();
  const answer = await pending;
  const summary = "Blind review execution failed: Blind reviewer turn timed out (60s)";
  assert.deepEqual([answer.verdict, answer.summary], ["inconclusive", summary]);
  assert.match(answer.reviewerTurnId, /^turn-failed-[0-9a-f]{8}$/);
  assert.match(answer.objections[0].objectionId, /^obj-err-[0-9a-f]{8}$/);
  const last = journal().at(-1);
  assert.deepEqual([last?.type, last?.data.verdict], ["AdversarialReviewRecorded", "inconclusive"]);
  assert.equal(timers.count().running, 0);
});

test("review.dispatch: a turn that is cancelled, and an approval that the reviewer asks for", async t => {
  const { harness, call, dispatch, refused, journal } = await reviewHost(t);
  const active = () => harness.listSessions().find(s => s.activeTurnId);
  const slow = dispatch({ testDirective: "[SLOW]" });
  const session = await until("the turn starts", active);
  // The project cannot be closed under a review.
  assert.equal((await refused("host.projects.close"))[0], "ATTEMPT_ACTIVE");
  await call("harness.turn.interrupt", { sessionId: session.sessionId });
  const cancelled = await slow;
  assert.deepEqual(
    [cancelled.verdict, cancelled.summary, cancelled.reviewerTurnId],
    ["inconclusive", "Blind review turn was cancelled before producing a verdict.", session.activeTurnId],
  );
  assert.deepEqual(
    journal()
      .slice(-2)
      .map((e: EventRecord) => e.data.outcome ?? e.data.verdict),
    ["cancelled", "inconclusive"],
  );

  // Supervised: the tool of a reviewer waits for a decision, as in any other session.
  const asking = dispatch({ testDirective: "[APPROVAL]" });
  const [approval] = await until("the approval", () => {
    const open = harness.listApprovals({}).filter(a => !a.decision);
    return open.length > 0 && open;
  });
  assert.equal(approval.sessionId, active()?.sessionId);
  await call("harness.approval.decide", { approvalId: approval.approvalId, decision: "deny" });
  assert.equal((await asking).verdict, "invalid");
});

test("review.dispatch: the reviewer has ended when the answer comes, however the review went", async t => {
  const { harness, call, dispatch, refused, journal } = await reviewHost(t);
  const agents = startedAgents(t);
  /** Dispatches a review and, if there is something to do meanwhile, does it once the turn has started. */
  const review = async (testDirective: string, meanwhile?: (sessionId: string) => unknown) => {
    const answer = dispatch({ testDirective });
    if (meanwhile) {
      const active = await until("the turn starts", () => harness.listSessions().find(s => s.activeTurnId));
      await meanwhile(active.sessionId);
    }
    return (await answer).verdict;
  };
  const cases: [label: string, run: () => Promise<unknown>, outcome: string][] = [
    ["an answer", () => review(""), "approve"],
    ["no valid answer", () => review("[FORCE_INVALID_REVIEW]"), "invalid"],
    ["the agent dies", () => review("[SLOW]", () => agents.at(-1)!.kill()), "invalid"],
    ["cancelled", () => review("[SLOW]", sessionId => call("harness.turn.interrupt", { sessionId })), "inconclusive"],
    [
      "refused by the journal",
      async () =>
        (await refused("review.dispatch", { attempt: "R0", reviewerProfileId: REVIEWER, requestId: "target" }))[0],
      "REQUEST_ID_REUSED",
    ],
  ];
  for (const [index, [label, run, outcome]] of cases.entries()) {
    assert.equal(await run(), outcome, label);
    assert.equal(agents.length, index + 1, label);
    assert.equal(agents[index].runs, false, label);
    const { sessionId, live } = harness.listSessions().at(-1)!;
    assert.equal(live, false, label);
    assert.ok((await call("harness.wire.read", { sessionId })).records.length > 0, label);
    const last = journal().at(-1)!;
    if (last.type === "AdversarialReviewRecorded") assert.equal(last.data.reviewerSessionId, sessionId, label);
  }
});

test("review.dispatch: the reviewer works in a folder of its own, which is gone when the answer comes", async t => {
  const { root, server, harness, project, dispatch, refused, eventsAfter } = await reviewHost(t);
  const folders = agentFolders(t);
  const seq = project.events.length;
  assert.equal((await dispatch()).verdict, "approve");
  const model = { attempt: "R0", reviewerProfileId: REVIEWER, reviewerModel: "reject-me" };
  assert.equal((await refused("review.dispatch", model))[0], "MODEL_SELECTION_REJECTED");
  for (const { data } of eventsAfter(seq)) assert.equal(JSON.stringify(data).includes("adept-blind-review-"), false);

  // Also when a folder cannot be deleted.
  const reported = t.mock.method(console, "error", () => {});
  const failing = t.mock.method(fs.promises, "rm", () => Promise.reject(new Error("EBUSY")));
  assert.equal((await dispatch()).verdict, "approve");
  assert.equal(reported.mock.callCount(), 1);
  failing.mock.restore();
  const left = folders().at(-1)!;
  assert.equal(fs.existsSync(left), true);
  fs.rmdirSync(left);

  // And when the host stops.
  const answer = assert.rejects(dispatch({ testDirective: "[SLOW]" }), /connection closed/);
  await until("the turn starts", () => harness.listSessions().some(s => s.activeTurnId));
  assert.equal(fs.existsSync(folders().at(-1)!), true);
  await server.close();
  await answer;

  assert.equal(new Set(folders()).size, 4);
  for (const dir of folders()) {
    assert.match(path.basename(dir), /^adept-blind-review-/);
    assert.ok(path.relative(root, dir).startsWith(".."), dir);
    assert.equal(fs.existsSync(dir), false, dir);
  }
});

test("review.dispatch: at the time limit the review is recorded, then the turn and the agent end", async t => {
  const { project, harness, dispatch, call, eventsAfter } = await reviewHost(t);
  const timers = reviewTimers(t);
  const agents = startedAgents(t);
  const summary = "Blind review execution failed: Blind reviewer turn timed out (60s)";
  const cases: [directive: string, start: string[], end: string[]][] = [
    ["[SLOW]", [], []],
    // Does not react to a cancel.
    ["[STUBBORN_SLOW]", [], []],
    ["[APPROVAL]", ["ApprovalRequested"], ["ApprovalResolved"]],
  ];
  for (const [testDirective, start, end] of cases) {
    const seq = project.events.length;
    const pending = dispatch({ testDirective });
    const before = ["SessionStarted", "TurnStarted", ...start];
    await until(testDirective, () => project.events.length === seq + before.length);
    timers.fire();
    const answer = await pending;
    assert.deepEqual([answer.verdict, answer.summary], ["inconclusive", summary], testDirective);
    assert.match(answer.reviewerTurnId, /^turn-failed-/, testDirective);
    const events = eventsAfter(seq);
    assert.deepEqual(
      events.map(e => e.type),
      [...before, "AdversarialReviewRecorded", ...end, "TurnCompleted"],
      testDirective,
    );
    assert.equal(events.at(-1)!.data.outcome, "cancelled", testDirective);
    assert.equal(events[0].data.sessionId, answer.reviewerSessionId, testDirective);
    assert.equal(agents.at(-1)!.runs, false, testDirective);
    assert.equal(harness.listApprovals().filter(a => !a.decision).length, 0, testDirective);
  }
  // Nothing of these reviews keeps the project open.
  await call("host.projects.close");
});

test("review.dispatch: a reviewer that cannot be closed does not change the review", async t => {
  const { harness, dispatch, journal } = await reviewHost(t);
  const reported = t.mock.method(console, "error", () => {});
  const { close } = AcpTransport.prototype;
  const failing = t.mock.method(AcpTransport.prototype, "close", async function (this: AcpTransport) {
    await close.call(this);
    throw new Error("Not closed");
  });
  assert.equal((await dispatch()).verdict, "approve");
  assert.ok(failing.mock.callCount() > 0);
  const closing = t.mock.method(harness, "closeSession", async () => {
    throw new Error("Not closed either");
  });
  const answer = await dispatch();
  assert.equal(answer.verdict, "approve");
  assert.equal(journal().at(-1)!.data.reviewId, answer.reviewId);
  assert.equal(closing.mock.callCount(), 1);
  assert.match(String(reported.mock.calls.at(-1)?.arguments[0]), /Not closed either/);
});

test("host.projects.close right after a review waits for the end of the reviewer", async t => {
  const { root, project, dispatch, call } = await reviewHost(t);
  const agents = startedAgents(t);
  const closed = new Promise<boolean>((resolve, reject) => {
    project.onCommit(e => {
      if (e.type !== "AdversarialReviewRecorded") return;
      // The agent has answered, but it has not ended yet.
      call("host.projects.close").then(() => resolve(agents[0].runs), reject);
    });
  });
  const { reviewId } = await dispatch();
  assert.equal(await closed, false);
  const reopened = new Project(root);
  const recorded = reopened.adversarialReviews.has(reviewId);
  reopened.close();
  assert.ok(recorded);
});

test("close() during a review: the reviewer ends first, and its failed turn is recorded as no verdict", async t => {
  const { root, server, harness, dispatch } = await reviewHost(t);
  const agents = startedAgents(t);
  const answer = assert.rejects(dispatch({ testDirective: "[SLOW]" }), /connection closed/);
  await until("the turn starts", () => harness.listSessions().some(s => s.activeTurnId));
  await server.close();
  assert.equal(agents[0].runs, false);
  await answer;
  const project = new Project(root);
  const last = project.events.slice(-3).map(e => [e.type, e.data.outcome ?? e.data.verdict, e.data.summary]);
  project.close();
  assert.deepEqual(last, [
    ["TurnStarted", undefined, undefined],
    ["TurnCompleted", "failed", undefined],
    ["AdversarialReviewRecorded", "invalid", "Blind review turn failed: ACP agent transport closed"],
  ]);
});

test("review.record, review.objection.decide and review.submit: their own request IDs, and what a client cannot say", async t => {
  const { call, refused, send, journal, projectId } = await reviewHost(t);
  const review = { reviewId: "r1", attempt: "R0", reviewerProfileId: "human", verdict: "approve", summary: "Fine" };
  const events = journal().length;
  // Refused before the journal, which does not know this attempt, is asked.
  const forged = { ...review, attempt: "zz", origin: "harness_dispatch" };
  assert.deepEqual(await refused("review.record", forged), [
    "INVALID_REQUEST",
    "Client RPC review.record cannot assert origin 'harness_dispatch'; use review.dispatch instead",
  ]);
  assert.equal(journal().length, events);
  const recorded = await call("review.record", { ...review, origin: "other" });
  assert.deepEqual([recorded.requestId, recorded.data.origin], ["review/r1", "manual_import"]);

  const decision = { reviewId: "rev-0", objectionId: "o0", status: "addressed", reason: "Done" };
  const addressed = await call("review.objection.decide", { ...decision, resolvedByAttempt: "R1" });
  assert.equal(addressed.requestId, "objection/o0/addressed");
  assert.deepEqual(addressed.data, { ...decision, resolvedByAttempt: "R1" });
  const own = await call("review.objection.decide", { ...decision, objectionId: "o1", requestId: "mine" });
  assert.equal(own.requestId, "mine");

  const { target } = await call("project.inspect");
  const command = {
    bindingId: "oscillator.period",
    candidate: "R1",
    decision: "Rejected",
    expectedAccepted: null,
    expectedTarget: target,
    reason: "NaN",
  };
  // Without a project and a request in the params, those of `meta`.
  const receipt = await send("review.submit", command, { projectId, requestId: "decide-R1" });
  const last = journal().at(-1);
  assert.deepEqual([last?.requestId, last?.data.attempt], ["decide-R1", "R1"]);
  assert.deepEqual(receipt, await call("journal.receipt", { requestId: "decide-R1" }));
});

test("review.submit fails closed on results with zero checks, accepts after a passing verification, and still allows rejection (#208)", async t => {
  let seededSource = "";
  let seededEnv = "";
  const { call, send, projectId } = await reviewHost(t, p => {
    seedResults(p);
    const target = p.target!;
    const source = p.put(Buffer.from("print(1)"));
    const environment = p.json({ runtime: "test" });
    seededSource = source;
    seededEnv = environment;
    p.commit({
      requestId: "nochecks/run",
      type: "RunRequested",
      data: { attempt: "NO_CHECKS", bindingId: "oscillator.period", target, source, environment },
    });
    p.finishV2("nochecks/finish", {
      schema: 2,
      attempt: { attemptId: "NO_CHECKS", inputRevision: target, source, environment },
      bindingId: "oscillator.period",
      sourceDigest: source,
      environmentDigest: environment,
      inputDigests: {},
      primaryArtifactId: "log",
      artifacts: [
        {
          artifactSchemaVersion: 2,
          artifactId: "log",
          kind: "custom",
          label: "Log",
          mediaType: "text/plain",
          display: "text",
          digest: p.put(Buffer.from("the log")),
        },
      ],
      execution: {
        engineId: "adept.script.node",
        engineVersion: process.version,
        entrypoint: "fixture.mjs",
        sourceDigest: source,
        environmentDigest: environment,
      },
      reproducibility: {
        criterion: "numerical",
        atol: 1e-9,
        rtol: 1e-9,
        conditions: ["deterministic_local"],
        environmentDigest: environment,
        seeds: {},
        knownNondeterminism: [],
      },
      checks: [],
    });
  });
  const { target } = await call("project.inspect");

  // NO_CHECKS has checks: [] — accepting must fail closed with CANDIDATE_INELIGIBLE (checks_incomplete)
  await assert.rejects(
    () =>
      send(
        "review.submit",
        {
          bindingId: "oscillator.period",
          candidate: "NO_CHECKS",
          decision: "Accepted",
          expectedAccepted: null,
          expectedTarget: target,
        },
        { projectId, requestId: "accept-nochecks-fail" },
      ),
    (err: unknown) => {
      const f = (err as { failure?: { code?: string; details?: { reasons?: string[] } } })?.failure;
      return f?.code === "CANDIDATE_INELIGIBLE" && Boolean(f.details?.reasons?.includes("checks_incomplete"));
    },
  );

  // Rejecting a zero-check result with a reason is still allowed
  const rejected = await send(
    "review.submit",
    {
      bindingId: "oscillator.period",
      candidate: "NO_CHECKS",
      decision: "Rejected",
      expectedAccepted: null,
      expectedTarget: target,
      reason: "No verification checks recorded",
    },
    { projectId, requestId: "reject-nochecks-ok" },
  );
  assert.equal(rejected.decision, "Rejected");

  // Recording a passing verification makes a zero-check result eligible for acceptance (after withdrawing rejection)
  await send(
    "review.withdraw",
    {
      bindingId: "oscillator.period",
      candidate: "NO_CHECKS",
      expectedAccepted: null,
      expectedTarget: target,
      withdrawnEventId: rejected.eventId,
      reason: "Re-evaluating after adding verification",
    },
    { projectId, requestId: "withdraw-nochecks" },
  );
  await send(
    "science.verify.record",
    {
      check: {
        checkId: "chk-manual-1",
        targetAttempt: "NO_CHECKS",
        bindingId: "oscillator.period",
        name: "manual_check",
        engine: "script",
        criterion: "residual <= 1e-6",
        observed: 0,
        passed: true,
        blocking: true,
        sourceDigest: seededSource,
        envDigest: seededEnv,
      },
    },
    { projectId, requestId: "verify-nochecks-pass" },
  );
  const accepted = await send(
    "review.submit",
    {
      bindingId: "oscillator.period",
      candidate: "NO_CHECKS",
      decision: "Accepted",
      expectedAccepted: null,
      expectedTarget: target,
    },
    { projectId, requestId: "accept-nochecks-after-check" },
  );
  assert.equal(accepted.decision, "Accepted");
});
