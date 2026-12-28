// @story US-105, US-107
// What the profiles of the agents, their diagnostics and their models must keep while they move out of `host.ts` (R3, #63):
// `harness.catalog.list`, `harness.profile.*`, `harness.diagnostics.list`, `harness.conformance.run`, `harness.live.probe`
// and `harness.models.*`. Which login and which home folder count, in which order a request is refused, what is recorded,
// and which model is the default. No agent of this computer is started, looked for or asked for its login. The timers of
// the two checks are in host-shutdown.test.ts, a model catalog that comes too late in keychain-settings.test.ts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import type { ChildProcess } from "node:child_process";
import type { HarnessDiagnosticsStore } from "../apps/server/src/config.ts";
import { HostClient } from "../apps/server/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";
import type {
  CredentialGrantCheck,
  HarnessProfile,
  HostConfig,
  ServiceError,
} from "../packages/contracts/src/index.ts";
import { WatchedProcess } from "./watched-process.ts";
import { resolveMockAgentScript } from "../packages/harness-conformance/src/index.ts";
import {
  AcpTransport,
  BUILTIN_HARNESS_PROFILES,
  computeExecutableDigest,
  HarnessManager,
  InMemoryKeychainBackend,
  probeHarnessProfile,
  resolveCodexAccountKey,
  type ModelHealthStore,
} from "../packages/harness/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { rpcHost, seedTurn } from "./rpc-fixture.ts";

type StartInput = Parameters<HarnessManager["startSession"]>[0];

const CODEX = BUILTIN_HARNESS_PROFILES.find(p => p.id === "codex")!;
const MOCK = resolveMockAgentScript("acp");

/** A keychain that can be unreadable. */
class TestKeychain extends InMemoryKeychainBackend {
  broken = false;
  override listRefs() {
    if (this.broken) throw new Error("The keychain is locked");
    return super.listRefs();
  }
}

/** A host that finds only the programs in `bin` and the logins in `home` and `env`, with a client for each transport. */
async function profilesHost(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adept-profiles-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 }));
  const [home, bin] = ["home", "bin"].map(name => path.join(dir, name));
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.mkdirSync(bin);
  const env: NodeJS.ProcessEnv = { PATH: bin };
  const keychain = new TestKeychain();
  const probeEnv = { env, homeDir: home };
  const host = await rpcHost(t, seedTurn, probeEnv, { keychain });
  const { harness } = host.server.openProject(host.root);
  const connect = async (transport: "ipc" | "ws") => {
    const { client } = await HostClient.connect({ hostDir: path.join(host.base, "host"), transport });
    t.after(() => client.close());
    return client;
  };
  const clients = { ipc: await connect("ipc"), ws: await connect("ws") };
  const call = (method: string, params: object = {}, projectId?: string, client = clients.ipc): Promise<RpcResult> =>
    client.requestByName<RpcResult>(method, params as Record<string, unknown>, projectId ? { projectId } : undefined);
  /** The code and the message of a request that must fail. */
  const refused = (method: string, params: object = {}, projectId?: string) =>
    call(method, params, projectId).then(
      () => assert.fail(`${method} must fail`),
      (err: ServiceError) => [err.failure.code, err.failure.message],
    );
  const register = (id: string, more: object = {}): Promise<HarnessProfile> =>
    call("harness.profile.register", {
      profile: { id, name: "Mine", executable: process.execPath, arguments: [MOCK], envRefs: [], ...more },
    });
  /** Logs Codex in as this account. */
  const logIn = (account: string) =>
    fs.writeFileSync(
      path.join(home, ".codex", "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", account_id: account }),
    );
  const diagnostics = async () => (await call("harness.diagnostics.list")).diagnostics;
  /** What the host says about the keys of an agent. */
  const grantCheck = async (profileId: string): Promise<CredentialGrantCheck> =>
    (await call("harness.profile.probe", { profileId, checkVersion: false })).credentialGrant;
  /** What the window sends when the user approves the keys of an agent. */
  const approve = async (profileId: string, more: object = {}) => {
    const { executableDigest, argumentsDigest } = await grantCheck(profileId);
    const { profiles } = await call("harness.catalog.list");
    const { envRefs } = profiles.find((p: HarnessProfile) => p.id === profileId);
    const grant = { envRefs, executableDigest, argumentsDigest, grantedAt: new Date().toISOString(), ...more };
    await call("host.config.update", { patch: { profileCredentialGrants: { [profileId]: grant } } });
    return grant;
  };
  return {
    ...host,
    dir,
    home,
    bin,
    env,
    keychain,
    probeEnv,
    harness,
    clients,
    call,
    refused,
    register,
    logIn,
    diagnostics,
    grantCheck,
    approve,
  };
}

/** A program that only prints its version. */
function fakeProgram(dir: string, name: string, version: string) {
  const windows = process.platform === "win32";
  const file = path.join(dir, windows ? `${name}.cmd` : name);
  fs.writeFileSync(file, windows ? `@echo off\r\necho ${version}\r\n` : `#!/bin/sh\necho ${version}\n`, {
    mode: 0o755,
  });
  return file;
}

/** The timers of exactly `ms` that were set and not cleared. `fire` ends them at once. */
function timersOf(t: TestContext, ms: number) {
  const running = new Map<unknown, () => void>();
  const { setTimeout: setTimer, clearTimeout: clearTimer } = globalThis;
  const set = t.mock.method(globalThis, "setTimeout", ((fn: () => void, after?: number, ...args: unknown[]) => {
    const timer = (setTimer as (fn: () => void, ms?: number, ...args: unknown[]) => NodeJS.Timeout)(fn, after, ...args);
    if (after === ms) running.set(timer, fn);
    return timer;
  }) as typeof setTimeout);
  const clear = t.mock.method(globalThis, "clearTimeout", (timer?: NodeJS.Timeout) => {
    running.delete(timer);
    clearTimer(timer);
  });
  return {
    running: () => running.size,
    fire: () => {
      for (const [timer, fn] of running) {
        clearTimer(timer as NodeJS.Timeout);
        fn();
      }
    },
    restore: () => {
      set.mock.restore();
      clear.mock.restore();
    },
  };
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

test("harness.catalog.list, profile.register and profile.remove: the built-in profiles stay, over IPC and WebSocket", async t => {
  const { clients, call, refused } = await profilesHost(t);
  const profile = { id: "acp:mine", name: " Mine ", executable: "mine", arguments: ["acp"], envRefs: ["MY_KEY"] };
  const registered = { ...profile, name: "Mine", builtin: false, transport: "acp", tier: "experimental" };
  for (const client of [clients.ipc, clients.ws]) {
    const catalog = async () => (await call("harness.catalog.list", {}, undefined, client)).profiles;
    assert.deepEqual(await catalog(), BUILTIN_HARNESS_PROFILES);
    const added = await call("harness.profile.register", { profile }, undefined, client);
    assert.deepEqual(added, { ...added, ...registered });
    assert.deepEqual(await catalog(), [...BUILTIN_HARNESS_PROFILES, added]);
    // The profile may also be the params themselves.
    const flat = await call("harness.profile.register", { ...profile, name: "Flat" }, undefined, client);
    assert.deepEqual(flat, { ...added, name: "Flat" });
    assert.deepEqual(await catalog(), [...BUILTIN_HARNESS_PROFILES, flat]);
    const remove = (params: object) => call("harness.profile.remove", params, undefined, client);
    assert.deepEqual(await remove({ profileId: profile.id }), { removed: true });
    assert.deepEqual(await remove({ profileId: profile.id }), { removed: false });
    assert.deepEqual(await remove({ profileId: "" }), { removed: false });
  }
  assert.deepEqual(await refused("harness.profile.remove", { profileId: "codex" }), [
    "INVALID_REQUEST",
    "Cannot remove built-in profile: codex",
  ]);
  assert.deepEqual(await refused("harness.profile.register", { profile: { ...profile, id: "codex" } }), [
    "INVALID_REQUEST",
    "Custom ACP profile id must match acp:<slug>",
  ]);
});

test("harness.profile.probe: one profile or all, with the version unless it is refused, and the login of this host", async t => {
  const { env, keychain, probeEnv, call, refused, register } = await profilesHost(t);
  const profile = await register("acp:mine", { envRefs: ["PROBE_KEY"] });
  const probe = (params: object = {}) => call("harness.profile.probe", { profileId: profile.id, ...params });
  const login = async () => {
    const { authStatus, activeSource } = await probe({ checkVersion: false });
    return [authStatus, activeSource];
  };

  const plain = await probe();
  const { credentialGrant, ...found } = plain;
  assert.deepEqual(found, probeHarnessProfile(profile, probeEnv));
  assert.equal(credentialGrant.problem, "missing");
  assert.deepEqual([plain.cliPath, plain.cliVersion, plain.ready], [process.execPath, process.version, false]);
  assert.equal((await probe({ checkVersion: false })).cliVersion, null);
  for (const checkVersion of [null, true]) assert.equal((await probe({ checkVersion })).cliVersion, process.version);

  assert.deepEqual(await login(), ["needs-login", "none"]);
  env.PROBE_KEY = "from-env";
  assert.deepEqual(await login(), ["ready", "env"]);
  keychain.set("PROBE_KEY", "from-keychain");
  assert.deepEqual(await login(), ["ready", "keychain"]);
  const all = async (params: object = {}) => (await call("harness.profile.probe", params)).results as RpcResult[];
  assert.equal((await all()).at(-1).activeSource, "keychain");
  // A keychain that cannot be read counts as an empty one.
  keychain.broken = true;
  assert.deepEqual(await login(), ["ready", "env"]);
  assert.equal((await all()).at(-1).activeSource, "env");

  const ids = [...BUILTIN_HARNESS_PROFILES.map(p => p.id), profile.id];
  for (const profileId of [undefined, "", null]) {
    assert.deepEqual(
      (await all({ profileId })).map(r => r.profileId),
      ids,
    );
  }
  assert.equal((await all()).at(-1).cliVersion, process.version);
  assert.equal((await all({ checkVersion: false })).at(-1).cliVersion, null);
  assert.deepEqual(await refused("harness.profile.probe", { profileId: "none" }), [
    "HARNESS_UNAVAILABLE",
    "Unknown profile: none",
  ]);
});

test("harness.conformance.run: the mock agent, unless a profile of the user asks for its own program", async t => {
  const { call, refused, register, diagnostics } = await profilesHost(t);
  const mine = await register("acp:mine", { envRefs: ["MY_KEY"], arguments: ["--mine"], nativeBinary: "mine" });
  const started: { profile: HarnessProfile; input: StartInput }[] = [];
  t.mock.method(HarnessManager.prototype, "startSession", async function (this: HarnessManager, input: StartInput) {
    const { profiles } = this as unknown as { profiles: { get: (id: string) => HarnessProfile } };
    started.push({ profile: profiles.get(input.profileId), input });
    throw new Error("Stopped by the test");
  });
  const run = async (params: object) => {
    assert.deepEqual(await refused("harness.conformance.run", params), ["SERVICE_ERROR", "Stopped by the test"]);
    const [{ profile, input }] = started.splice(0);
    assert.equal(input.permissionMode, "supervised");
    const { executable, arguments: args, transport, envRefs, nativeBinary, fallbackExecutable } = profile;
    return { executable, args, transport, envRefs, nativeBinary, fallbackExecutable };
  };
  const mock = (kind: "acp" | "codex") => ({
    executable: process.execPath,
    args: [resolveMockAgentScript(kind)],
    transport: kind === "codex" ? "codex-app-server" : "acp",
    envRefs: ["TEST_HARNESS_SECRET"],
    nativeBinary: undefined,
    fallbackExecutable: undefined,
  });
  assert.deepEqual(await run({ profileId: "codex" }), mock("codex"));
  assert.deepEqual(await run({ profileId: "claude-code" }), mock("acp"));
  // The program of a built-in profile is not started here, also when a client asks for it.
  assert.deepEqual(await run({ profileId: "codex", useProfileExecutable: true }), mock("codex"));
  assert.deepEqual(await run({ profileId: mine.id }), mock("acp"));
  assert.deepEqual(await run({ profileId: mine.id, useProfileExecutable: true }), {
    ...mock("acp"),
    args: ["--mine"],
    envRefs: ["MY_KEY"],
    nativeBinary: "mine",
  });
  for (const profileId of ["", "none"]) {
    assert.deepEqual(await refused("harness.conformance.run", { profileId }), [
      "HARNESS_UNAVAILABLE",
      `Unknown profile: ${profileId}`,
    ]);
  }
  assert.ok(
    Object.values(await diagnostics()).every(record => record === null),
    "a run that fails leaves no record",
  );
});

test("harness.conformance.run: the time limit is 30 s, or what the client asks for between 1 and 60 s", async t => {
  const { refused, register, diagnostics } = await profilesHost(t);
  const { id: profileId } = await register("acp:mine");
  let stop: (() => void) | undefined;
  t.mock.method(
    HarnessManager.prototype,
    "startSession",
    () => new Promise((_, reject) => (stop = () => reject(new Error("Stopped by the test")))),
  );
  for (const [timeoutMs, limit] of [
    [undefined, 30_000],
    [null, 30_000],
    [999, 30_000],
    [1000, 1000],
    [1501, 1501],
    [60_001, 60_000],
  ] as const) {
    stop = undefined;
    const timers = timersOf(t, limit);
    const run = refused("harness.conformance.run", { profileId, timeoutMs });
    await until("the suite starts", () => stop);
    assert.equal(timers.running(), 1, `${timeoutMs}: ${limit} ms`);
    timers.fire();
    assert.deepEqual(await run, [
      "HARNESS_UNAVAILABLE",
      `Conformance suite timed out after ${Math.round(limit / 1000)}s`,
    ]);
    timers.restore();
    stop!();
  }
  assert.equal((await diagnostics())[profileId], null);
});

test("harness.conformance.run and harness.diagnostics.list: what is recorded, and when it is no longer true", async t => {
  const { home, bin, keychain, call, register, logIn, diagnostics } = await profilesHost(t);
  const { id } = await register("acp:mine");
  logIn("alice");
  const codexPath = fakeProgram(bin, "codex", "fake 1.0");
  const run = async (profileId: string) => {
    const { report, diagnostic, ...rest } = await call("harness.conformance.run", { profileId });
    assert.deepEqual(rest, {});
    assert.deepEqual([report.profileId, report.passed], [profileId, true], JSON.stringify(report));
    assert.deepEqual([diagnostic.conformancePassed, diagnostic.conformanceChecks], [true, report.checks]);
    assert.ok(Date.parse(diagnostic.conformanceAt));
    // A check of the protocol says nothing about the real agent.
    assert.equal(diagnostic.liveVerified, undefined);
    return diagnostic;
  };
  // The report is about the mock agent, the record about the program of the profile.
  const mine = await run(id);
  assert.deepEqual(
    [mine.cliVersion, mine.executablePath, mine.executableDigest, mine.transport, mine.accountKey],
    [process.version, process.execPath, computeExecutableDigest(process.execPath), "acp", "default"],
  );
  const codex = await run("codex");
  const accountKey = resolveCodexAccountKey(home);
  assert.match(accountKey, /^chatgpt:/);
  assert.deepEqual(
    [codex.cliVersion, codex.executablePath, codex.executableDigest, codex.transport, codex.accountKey],
    ["fake 1.0", codexPath, computeExecutableDigest(codexPath), "codex-app-server", accountKey],
  );

  const listed = await diagnostics();
  assert.deepEqual(Object.keys(listed), [...BUILTIN_HARNESS_PROFILES.map(p => p.id), id]);
  assert.deepEqual([listed.codex.stale, listed[id].stale, listed.qoder], [false, false, null]);
  keychain.broken = true;
  assert.deepEqual(await diagnostics(), listed);

  const staleReason = async () => (await diagnostics()).codex.staleReason;
  logIn("bob");
  assert.equal(await staleReason(), "Account or credentials changed");
  logIn("alice");
  assert.equal(await staleReason(), undefined);
  // The list does not start the program to ask for its version: it only sees another file.
  fakeProgram(bin, "codex", "fake 2.0");
  assert.equal(await staleReason(), "Harness executable changed");
});

test("harness.live.probe: one supervised turn in the name of the client, and what is recorded for each outcome", async t => {
  const { server, projectId, home, harness, clients, call, refused, register, logIn, diagnostics } =
    await profilesHost(t);
  const { id: profileId } = await register("acp:mine");
  await register("acp:login", { envRefs: ["PROBE_KEY"] });
  logIn("alice");
  // Even where new sessions get more rights, this one does not.
  await call("host.config.update", { patch: { maxPermissionCeiling: "auto", defaultPermissionMode: "auto" } });
  let session: object = {};
  let turn: object = {};
  const starts = t.mock.method(harness, "startSession", (async () => ({ sessionId: "s9", ...session })) as never);
  const sends = t.mock.method(harness, "sendTurn", (async () => turn) as never);
  const probe = (params: object = {}, client?: HostClient) =>
    call("harness.live.probe", { profileId, ...params }, projectId, client);

  turn = { outcome: "completed", text: "OK", resolvedModel: "m-turn", modelSelectionVerified: true };
  const { clientId } = [...(server as unknown as { clients: Set<{ clientId: string }> }).clients].at(-1)!;
  const { diagnostic, ...answer } = await probe({ permissionMode: "full", prompt: "Mine", model: "  " }, clients.ws);
  assert.deepEqual(answer, {
    verified: true,
    outcome: "completed",
    resolvedModel: "m-turn",
    modelSelectionVerified: true,
  });
  assert.deepEqual(diagnostic, {
    profileId,
    cliVersion: process.version,
    executablePath: process.execPath,
    executableDigest: computeExecutableDigest(process.execPath),
    transport: "acp",
    accountKey: "default",
    liveVerified: true,
    liveModel: "m-turn",
    liveError: null,
    liveAt: diagnostic.liveAt,
    stale: false,
  });
  const start = { model: null, permissionMode: "supervised", ownerClientId: clientId };
  assert.deepEqual(starts.mock.calls.at(-1)!.arguments, [{ ...start, profileId, allowUnverifiedAuth: true }]);
  const sent = { sessionId: "s9", prompt: "ADEPT live probe: reply with OK only.", ownerClientId: clientId };
  assert.deepEqual(sends.mock.calls.at(-1)!.arguments, [{ ...sent, awaitCompletion: true }]);

  await probe({ model: " m-pin " }, clients.ws);
  assert.deepEqual(starts.mock.calls.at(-1)!.arguments, [
    { ...start, profileId, model: "m-pin", allowUnverifiedAuth: true },
  ]);
  assert.deepEqual(sends.mock.calls.at(-1)!.arguments, [{ ...sent, pinnedModel: "m-pin", awaitCompletion: true }]);

  // Only a profile of the user without a named key may start without a login.
  for (const other of ["acp:login", "codex"]) {
    const { accountKey } = (await probe({ profileId: other }, clients.ws)).diagnostic;
    assert.equal(accountKey, other === "codex" ? resolveCodexAccountKey(home) : "default");
    assert.deepEqual(starts.mock.calls.at(-1)!.arguments, [{ ...start, profileId: other, allowUnverifiedAuth: false }]);
  }

  const failed = { verified: false, resolvedModel: null, modelSelectionVerified: false };
  for (const [ofSession, ofTurn, expected, error] of [
    // The model of the turn, then of the session, then the one that the turn used.
    [{ resolvedModel: "m-s" }, { outcome: "completed", text: "OK", effectiveModel: "m-e" }, { resolvedModel: "m-s" }],
    [{}, { outcome: "completed", text: "OK", effectiveModel: "m-e" }, { resolvedModel: "m-e" }],
    [{}, { outcome: "completed", text: "OK" }, {}],
    [{}, { outcome: "completed", text: " \n" }, failed],
    [{}, { outcome: "completed" }, failed],
    [{}, { outcome: "failed", text: "OK", error: "No credit" }, failed, "No credit"],
    [{}, { outcome: "cancelled", text: "OK" }, failed],
  ] as [object, { outcome: string }, object, string?][]) {
    session = ofSession;
    turn = ofTurn;
    const { diagnostic: record, ...outcome } = await probe();
    const full = { ...failed, verified: true, outcome: ofTurn.outcome, ...expected };
    assert.deepEqual(outcome, full, JSON.stringify(ofTurn));
    assert.deepEqual(
      [record.liveVerified, record.liveModel, record.liveError],
      [full.verified, full.resolvedModel, error ?? null],
    );
    assert.equal(record.conformancePassed, undefined);
  }

  // From here on nothing may be recorded.
  const recorded = await diagnostics();
  turn = { status: "running" };
  assert.deepEqual(await refused("harness.live.probe", { profileId }, projectId), [
    "HARNESS_UNAVAILABLE",
    "Live probe turn did not finish",
  ]);
  const before = starts.mock.callCount();
  assert.deepEqual(await refused("harness.live.probe", { profileId: "none" }, projectId), [
    "HARNESS_UNAVAILABLE",
    "Unknown profile: none",
  ]);
  assert.deepEqual(await refused("harness.live.probe", { profileId }, "closed"), [
    "PROJECT_NOT_OPEN",
    "Project is not open in host: closed",
  ]);
  assert.equal(starts.mock.callCount(), before);

  let waiting = false;
  sends.mock.mockImplementation((() => new Promise(() => (waiting = true))) as never);
  const timers = timersOf(t, 45_000);
  const slow = refused("harness.live.probe", { profileId }, projectId);
  await until("the turn starts", () => waiting);
  assert.equal(timers.running(), 1);
  timers.fire();
  assert.deepEqual(await slow, ["SERVICE_ERROR", "Live probe timed out (45s)"]);
  // The agent was asked and did not answer. Everything else of the record stays.
  const timedOut = (await diagnostics())[profileId];
  assert.deepEqual(timedOut, {
    ...recorded[profileId],
    liveVerified: false,
    liveModel: timedOut.liveModel,
    liveError: "Live probe timed out (45s)",
    liveAt: timedOut.liveAt,
  });
  const recordedLast = await diagnostics();
  starts.mock.mockImplementation((async () => {
    throw new Error("Does not start");
  }) as never);
  assert.deepEqual(await refused("harness.live.probe", { profileId }, projectId), ["SERVICE_ERROR", "Does not start"]);
  assert.deepEqual(await diagnostics(), recordedLast);
});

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

test("harness.live.probe: the agent has ended when the answer comes, however the probe went", async t => {
  const { projectId, harness, call, refused, register, diagnostics, journal } = await profilesHost(t);
  const { id: profileId } = await register("acp:mine");
  const agents = startedAgents(t);
  const timers = timersOf(t, 45_000);
  // The prompt of a probe is always the same, so a directive for the mock agent is put in here.
  let directive = "";
  const { sendTurn } = harness;
  const sends = t.mock.method(harness, "sendTurn", ((input: Parameters<typeof sendTurn>[0]) =>
    sendTurn.call(harness, { ...input, prompt: directive + input.prompt })) as never);
  const probe = () => call("harness.live.probe", { profileId }, projectId);
  const failure = () => refused("harness.live.probe", { profileId }, projectId);
  const open = () => harness.listSessions().find(s => s.live);
  const timeout = async () => {
    const failed = failure();
    await until("the turn starts", () => open()?.activeTurnId && timers.running() === 1);
    if (directive === "[APPROVAL]") await until("the approval", () => harness.listApprovals().some(a => !a.decision));
    timers.fire();
    return failed;
  };
  const timedOut = ["SERVICE_ERROR", "Live probe timed out (45s)"];
  const outcomeOf = async (answer: Promise<RpcResult>) => (await answer).outcome;

  const cases: [label: string, directive: string, run: () => Promise<unknown>, answer: unknown, turn?: string][] = [
    ["an answer", "", () => outcomeOf(probe()), "completed", "completed"],
    [
      "the agent dies",
      "[SLOW]",
      async () => {
        const answer = outcomeOf(probe());
        await until("the turn starts", () => open()?.activeTurnId);
        agents.at(-1)!.kill();
        return answer;
      },
      "failed",
      "failed",
    ],
    ["the time limit", "[SLOW]", timeout, timedOut, "cancelled"],
    ["the time limit, and the agent does not react to a cancel", "[STUBBORN_SLOW]", timeout, timedOut, "cancelled"],
    ["the time limit, and the agent waits for an approval", "[APPROVAL]", timeout, timedOut, "cancelled"],
    [
      "the turn is refused",
      "",
      () => {
        sends.mock.mockImplementationOnce((() => Promise.reject(new Error("No turn"))) as never);
        return failure();
      },
      ["SERVICE_ERROR", "No turn"],
    ],
  ];
  for (const [index, [label, directiveOfCase, run, answer, turn]] of cases.entries()) {
    directive = directiveOfCase;
    assert.deepEqual(await run(), answer, label);
    const { liveVerified, liveError } = (await diagnostics())[profileId];
    if (answer === timedOut) assert.deepEqual([liveVerified, liveError], [false, timedOut[1]], label);
    assert.equal(agents.length, index + 1, label);
    assert.equal(agents[index].runs, false, label);
    assert.equal(open(), undefined, label);
    assert.equal(timers.running(), 0, label);
    assert.equal(harness.listApprovals().filter(a => !a.decision).length, 0, label);
    const last = journal().at(-1)!;
    assert.deepEqual([last.type, last.data.outcome], turn ? ["TurnCompleted", turn] : ["SessionStarted", undefined]);
  }

  // An agent that cannot be closed changes neither the answer nor the record.
  directive = "";
  const reported = t.mock.method(console, "error", () => {});
  const closing = t.mock.method(harness, "closeSession", () => Promise.reject(new Error("Not closed")));
  const { diagnostic, ...answer } = await probe();
  assert.deepEqual([answer.verified, answer.outcome], [true, "completed"]);
  assert.deepEqual((await diagnostics())[profileId], diagnostic);
  sends.mock.mockImplementationOnce((() => Promise.reject(new Error("No turn"))) as never);
  assert.deepEqual(await failure(), ["SERVICE_ERROR", "No turn"]);
  assert.deepEqual((await diagnostics())[profileId], diagnostic, "nothing new is recorded");
  assert.equal(closing.mock.callCount(), 2);
  assert.match(String(reported.mock.calls.at(-1)?.arguments[0]), /live probe could not be closed: Not closed/);
});

test("harness.live.probe: nothing is recorded for an agent that was removed or replaced meanwhile", async t => {
  const { server, projectId, harness, call, refused, register, diagnostics } = await profilesHost(t);
  const id = "acp:mine";
  await register(id);
  t.mock.method(harness, "startSession", (async () => ({ sessionId: "s9" })) as never);
  let answer = (_turn: object) => {};
  const sends = t.mock.method(harness, "sendTurn", (() => new Promise(resolve => (answer = resolve))) as never);
  const timers = timersOf(t, 45_000);
  const good = { outcome: "completed", text: "OK" };
  const store = (server as unknown as { diagnostics: HarnessDiagnosticsStore }).diagnostics;
  const records = t.mock.method(store, "recordLive");

  for (const again of [false, true]) {
    for (const timeout of [false, true]) {
      const label = `${again ? "replaced" : "removed"}, ${timeout ? "no answer" : "an answer"}`;
      await register(id);
      const turns = sends.mock.callCount();
      const params = { profileId: id };
      const probe = timeout
        ? refused("harness.live.probe", params, projectId)
        : call("harness.live.probe", params, projectId);
      await until("the turn starts", () => sends.mock.callCount() > turns);
      await call("harness.profile.remove", params);
      if (again) await register(id, { name: "Another" });
      const before = await diagnostics();
      if (timeout) timers.fire();
      else answer(good);
      if (timeout) assert.deepEqual(await probe, ["SERVICE_ERROR", "Live probe timed out (45s)"], label);
      else {
        const { verified, diagnostic } = (await probe) as RpcResult;
        assert.deepEqual([verified, diagnostic], [true, null], label);
      }
      assert.equal(records.mock.callCount(), 0, label);
      assert.deepEqual(await diagnostics(), before, label);
    }
  }
});

test("harness.live.probe: its project does not close while the agent is asked", async t => {
  const { projectId, harness, call, refused, register, diagnostics } = await profilesHost(t);
  const { id: profileId } = await register("acp:mine");
  const { sendTurn } = harness;
  t.mock.method(harness, "sendTurn", ((input: Parameters<typeof sendTurn>[0]) =>
    sendTurn.call(harness, { ...input, prompt: "[SLOW]" })) as never);
  const timers = timersOf(t, 45_000);
  const probe = refused("harness.live.probe", { profileId }, projectId);
  await until("the turn starts", () => harness.hasActiveTurns() && timers.running() === 1);
  const [code] = await refused("host.projects.close", { projectId });
  assert.equal(code, "ATTEMPT_ACTIVE");
  timers.fire();
  assert.deepEqual(await probe, ["SERVICE_ERROR", "Live probe timed out (45s)"]);
  assert.equal((await diagnostics())[profileId].liveVerified, false);
  assert.deepEqual(await call("host.projects.close", { projectId }), { closed: projectId });
});

test("close() during a live probe: its agent ends first, and nothing is recorded", async t => {
  const { base, root, server, projectId, harness, call, register, diagnostics } = await profilesHost(t);
  const { id: profileId } = await register("acp:mine");
  await call("harness.live.probe", { profileId }, projectId);
  const recorded = (await diagnostics())[profileId];
  assert.equal(recorded.liveVerified, true);
  const agents = startedAgents(t);
  const { sendTurn } = harness;
  t.mock.method(harness, "sendTurn", ((input: Parameters<typeof sendTurn>[0]) =>
    sendTurn.call(harness, { ...input, prompt: "[SLOW]" })) as never);
  const answer = assert.rejects(call("harness.live.probe", { profileId }, projectId), /connection closed/);
  await until("the turn starts", () => harness.listSessions().some(s => s.activeTurnId));
  await server.close();
  assert.equal(agents[0].runs, false);
  await answer;
  const { records } = JSON.parse(fs.readFileSync(path.join(base, "host", "harness-diagnostics.json"), "utf8"));
  assert.deepEqual([records[profileId].liveVerified, records[profileId].liveAt], [true, recorded.liveAt]);
  const project = new Project(root);
  const last = project.events.at(-1)!;
  project.close();
  assert.deepEqual([last.type, last.data.outcome], ["TurnCompleted", "failed"]);
});

/** An agent that offers the models in the file next to it, and one named after its key and one after its folder. */
const MODELS_AGENT = `
import fs from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  console.log("models-agent 1.0");
  process.exit(0);
}
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send(id, { protocolVersion: 1 });
  if (method !== "session/new") return;
  const models = JSON.parse(fs.readFileSync(new URL("./models.json", import.meta.url), "utf8"));
  if (!models) {
    process.stderr.write("No models today");
    return setTimeout(() => process.exit(1), 50);
  }
  const [currentModelId] = models;
  const availableModels = models.map(modelId => ({ modelId, name: modelId.toUpperCase() }));
  availableModels.push({ modelId: "key", name: process.env.MODEL_KEY ?? "no key" }, { modelId: "cwd", name: params.cwd });
  send(id, { sessionId: "x", models: models.length ? { currentModelId, availableModels } : undefined });
});
`;

async function modelsHost(t: TestContext) {
  const host = await profilesHost(t);
  const agent = path.join(host.dir, "models-agent.mjs");
  fs.writeFileSync(agent, MODELS_AGENT);
  /** The models that the agent offers from now on, its default first. With null it ends instead. */
  const offer = (models: string[] | null) =>
    fs.writeFileSync(path.join(host.dir, "models.json"), JSON.stringify(models));
  offer(["m1", "m2"]);
  const { id: profileId } = await host.register("acp:models", { arguments: [agent], envRefs: ["MODEL_KEY"] });
  /** The clock of the host stands still; `pass` moves it. */
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const pass = (ms: number) => void (now += ms);
  const list = (params: object = {}): Promise<RpcResult> => host.call("harness.models.list", { profileId, ...params });
  const cached = async () => (await host.call("harness.models.list")).byProfile;
  const { modelHealth } = host.server as unknown as { modelHealth: ModelHealthStore };
  return { ...host, profileId, offer, pass, list, cached, modelHealth };
}

const labels = (result: RpcResult) => result.models.map((m: { label: string }) => m.label);

test("harness.models.list: a catalog is kept for 5 minutes, a failure for 15 s, and a good one outlives a bad refresh", async t => {
  const { profileId, offer, pass, list, cached, refused, clients, call } = await modelsHost(t);
  assert.deepEqual(await refused("harness.models.list", { profileId: "none" }), [
    "HARNESS_UNAVAILABLE",
    "Unknown profile: none",
  ]);
  assert.deepEqual(await cached(), {});

  const live = await list();
  assert.equal(live.status, "live");
  const folder = labels(live).at(-1);
  assert.deepEqual(labels(live), ["Mine Default (M1)", "M1", "M2", "no key", folder]);
  // Not the folder of the host, which can be the project of someone else.
  assert.match(path.basename(folder), /^adept-agent-probe-/);
  assert.equal(fs.existsSync(folder), false);
  assert.deepEqual(await cached(), { [profileId]: live });

  offer(["m3"]);
  pass(5 * 60_000 - 1);
  assert.deepEqual(labels(await list()), labels(live));
  assert.deepEqual(await call("harness.models.list", { profileId }, undefined, clients.ws), await list());
  // The age counts from the request that asked the agent.
  pass(1);
  const next = await list();
  assert.deepEqual(labels(next).slice(0, 2), ["Mine Default (M3)", "M3"]);
  offer(["m4"]);
  const refreshed = await list({ refresh: true });
  assert.equal(refreshed.configuredDefaultModel, "m4");

  // The agent ends, or offers nothing: the client gets the last good catalog with the new status, and it gets no younger.
  pass(60_000);
  offer(null);
  const kept = await list({ refresh: true });
  assert.deepEqual([kept.status, kept.message], ["default_only", "No models today"]);
  assert.deepEqual(labels(kept), labels(refreshed));
  offer([]);
  assert.deepEqual((await list({ refresh: true })).status, "default_only");
  assert.deepEqual(await cached(), { [profileId]: refreshed });
  pass(4 * 60_000 - 1);
  assert.equal((await list()).status, "live");
  pass(1);
  offer(["m5"]);
  assert.equal((await list()).configuredDefaultModel, "m5");

  // Without a good catalog the failure is kept, and only for 15 s.
  assert.deepEqual(await call("harness.models.resetHealth", { profileId }), { reset: true, profileId });
  assert.deepEqual(await cached(), {});
  offer(null);
  assert.equal((await list()).status, "default_only");
  offer(["m6"]);
  pass(14_999);
  assert.deepEqual([(await list()).status, (await list()).message], ["default_only", "No models today"]);
  pass(1);
  assert.equal((await list()).configuredDefaultModel, "m6");
});

test("harness.profile.remove: the models, the health and the checks of the agent do not outlive it", async t => {
  const { home, profileId, offer, list, cached, call, register, diagnostics, server, harness } = await modelsHost(t);
  const { modelHealth, diagnostics: checks } = server as unknown as {
    modelHealth: ModelHealthStore;
    diagnostics: HarnessDiagnosticsStore;
  };
  const agent = { arguments: [path.join(path.dirname(home), "models-agent.mjs")], envRefs: ["MODEL_KEY"] };
  const again = () => register(profileId, agent);
  const remove = (id = profileId) => call("harness.profile.remove", { profileId: id });
  const check = (id: string) =>
    checks.recordConformance({
      profileId: id,
      cliVersion: null,
      executablePath: null,
      executableDigest: null,
      transport: "acp",
      accountKey: "default",
      passed: true,
      checks: [],
    });
  await register("acp:other", agent);
  for (const id of [profileId, "acp:other"]) {
    await list({ profileId: id });
    modelHealth.recordSuccess(id, "default", "m2");
    check(id);
  }
  assert.deepEqual(Object.keys(await cached()).sort(), [profileId, "acp:other"]);

  // A removal that removes nothing drops nothing.
  assert.deepEqual(await remove("acp:none"), { removed: false });
  await assert.rejects(remove("codex"));
  assert.deepEqual(await remove(), { removed: true });
  assert.deepEqual(Object.keys(await cached()), ["acp:other"]);
  assert.deepEqual(Object.keys(await diagnostics()).includes(profileId), false);
  assert.equal(modelHealth.getSnapshot("acp:other", "default").lastVerifiedModel, "m2");
  assert.equal((await diagnostics())["acp:other"].stale, false);

  // Another agent with the same ID starts anew. Its old check is shown as out of date.
  await again();
  offer(["m7"]);
  const fresh = await list();
  assert.deepEqual([fresh.resolvedDefaultModel, fresh.verifiedModels ?? []], ["m7", []]);
  const { stale, staleReason } = (await diagnostics())[profileId];
  assert.deepEqual([stale, staleReason], [true, "The agent was removed"]);

  // A list that is on its way when the profile goes, or is replaced, still answers, but it is not kept.
  for (const replaced of [false, true]) {
    await call("harness.models.resetHealth", { profileId });
    const late = list();
    await remove();
    if (replaced) await again();
    assert.equal((await late).configuredDefaultModel, "m7");
    assert.deepEqual(Object.keys(await cached()), ["acp:other"], `replaced: ${replaced}`);
    if (!replaced) await again();
  }

  // The same for the models that a starting session reports.
  const start = () => harness.startSession({ profileId, allowUnverifiedAuth: true });
  const { sessionId } = await start();
  assert.ok((await cached())[profileId], "a session fills the cache");
  await harness.closeSession(sessionId);
  for (const replaced of [false, true]) {
    await call("harness.models.resetHealth", { profileId });
    const late = start();
    await remove();
    if (replaced) await again();
    await harness.closeSession((await late).sessionId);
    assert.deepEqual(Object.keys(await cached()), ["acp:other"], `a session, replaced: ${replaced}`);
    if (!replaced) await again();
  }
});

test("harness.models.list: the default is the model that worked last, then the configured one, and never one that failed", async t => {
  const { profileId, list, cached, call, refused, modelHealth } = await modelsHost(t);
  const live = await list();
  const summary = ({
    models,
    resolvedDefaultModel,
    defaultModelWarning,
    verifiedModels,
    unavailableModels,
  }: RpcResult) => ({
    label: models[0].label,
    resolvedDefaultModel,
    defaultModelWarning,
    verifiedModels: verifiedModels ?? [],
    unavailable: (unavailableModels ?? []).map((u: { id: string }) => u.id),
  });
  /** The same from the kept catalog and from the agent. */
  const both = async (expected: object) => {
    assert.deepEqual(summary(await list()), expected);
    assert.deepEqual(summary(await list({ refresh: true })), expected);
  };
  const plain = {
    label: "Mine Default (M1)",
    resolvedDefaultModel: "m1",
    defaultModelWarning: undefined,
    verifiedModels: [],
    unavailable: [],
  };
  await both(plain);
  modelHealth.recordSuccess(profileId, "default", "m2");
  modelHealth.recordSuccess("acp:other", "default", "m9");
  await both({ ...plain, label: "Mine Default (M2)", resolvedDefaultModel: "m2", verifiedModels: ["m2"] });
  modelHealth.recordUnavailable(profileId, "default", "m2", "gone");
  await both({ ...plain, unavailable: ["m2"] });
  modelHealth.recordUnavailable(profileId, "default", "m1", "no access");
  const none = { resolvedDefaultModel: undefined, defaultModelWarning: "m1: no access", verifiedModels: [] };
  const unavailable = ["m2", "m1"];
  // Known: the kept catalog drops the name of the model from the label, a new one keeps what the agent said.
  assert.deepEqual(summary(await list()), { ...none, label: "Mine Default", unavailable });
  assert.deepEqual(summary(await list({ refresh: true })), { ...none, label: "Mine Default (M1)", unavailable });
  // A model that is not in the catalog is shown by its ID. Only the kept catalog still warns of the configured one.
  modelHealth.recordSuccess(profileId, "default", "m-other");
  const other = { label: "Mine Default (m-other)", resolvedDefaultModel: "m-other", verifiedModels: ["m-other"] };
  assert.deepEqual(summary(await list()), { ...other, defaultModelWarning: "m1: no access", unavailable });
  assert.deepEqual(summary(await list({ refresh: true })), { ...other, defaultModelWarning: undefined, unavailable });

  // What a client gets without a profile is the catalog as it was kept.
  assert.equal((await cached())[profileId].models.length, live.models.length);
  for (const params of [{}, { profileId: "" }]) {
    assert.deepEqual(await refused("harness.models.resetHealth", params), ["INVALID_REQUEST", "profileId is required"]);
  }
  assert.deepEqual(await call("harness.models.resetHealth", { profileId }), { reset: true, profileId });
  await both(plain);
  assert.equal(modelHealth.getSnapshot("acp:other", "default").lastVerifiedModel, "m9");
});

test("harness.models.list: the agent gets the key that the user granted, and Codex the health of its account", async t => {
  const { bin, home, env, keychain, profileId, list, call, logIn, modelHealth, approve } = await modelsHost(t);
  env.MODEL_KEY = "from-env";
  keychain.set("MODEL_KEY", "from-keychain");
  const denied = await list();
  assert.deepEqual(
    [denied.status, denied.message],
    ["auth_required", `Custom ACP profile '${profileId}' requires explicit credential grant for MODEL_KEY`],
  );
  await approve(profileId);
  assert.equal(labels(await list({ refresh: true }))[3], "from-keychain");
  keychain.delete("MODEL_KEY");
  assert.equal(labels(await list({ refresh: true }))[3], "from-env");

  // Codex keeps its catalog in the home folder of the host's settings.
  fakeProgram(bin, "codex", "fake 1.0");
  const file = path.join(home, ".codex", "models_cache.json");
  fs.writeFileSync(file, JSON.stringify({ models: ["c1", "c2"].map(slug => ({ slug, display_name: slug })) }));
  logIn("alice");
  modelHealth.recordSuccess(CODEX.id, resolveCodexAccountKey(home), "c1");
  modelHealth.recordSuccess(CODEX.id, "default", "c2");
  const codex = () => call("harness.models.list", { profileId: CODEX.id });
  const alice = await codex();
  assert.deepEqual([alice.status, alice.resolvedDefaultModel], ["cache", "c1"]);
  logIn("bob");
  assert.equal((await codex()).resolvedDefaultModel, undefined);
});

test("the keys of a custom agent are approved for its program, its arguments and their names, and the host says what is missing", async t => {
  const {
    dir,
    bin,
    keychain,
    profileId,
    list,
    call,
    refused,
    register,
    grantCheck,
    approve,
    clients,
    projectId,
    harness,
  } = await modelsHost(t);
  keychain.set("MODEL_KEY", "the-key");
  const args = [path.join(dir, "models-agent.mjs")];
  /** The key that the agent got, or why it got none, from each place that can start it. */
  const outcome = async () => {
    const check = await grantCheck(profileId);
    const models = await list({ refresh: true });
    const params = { profileId, allowUnverifiedAuth: true };
    const started = await call("harness.session.start", params, projectId).then(
      async ({ sessionId }) => {
        await harness.closeSession(sessionId);
        return null;
      },
      (err: ServiceError) => {
        assert.equal(err.failure.code, "APPROVAL_REQUIRED");
        assert.ok(!JSON.stringify(err.failure).includes("the-key"));
        const { executableDigest, argumentsDigest, ...details } = err.failure.details as Record<string, unknown>;
        assert.deepEqual({ executableDigest, argumentsDigest }, digests(check));
        return details;
      },
    );
    if (check.problem) {
      assert.deepEqual(started, { profileId, envRef: "MODEL_KEY", grantProblem: check.problem });
      assert.equal(models.status, "auth_required");
      return check.problem;
    }
    assert.equal(started, null);
    return labels(models)[3];
  };
  const digests = ({ executableDigest, argumentsDigest }: CredentialGrantCheck) => ({
    executableDigest,
    argumentsDigest,
  });

  const check = await grantCheck(profileId);
  assert.deepEqual([check.executable, check.arguments], [process.execPath, args]);
  assert.equal(await outcome(), "missing");
  const grant = await approve(profileId);
  assert.equal(await outcome(), "the-key");

  // An approval for other arguments. How they are split and their order count.
  const digestsOf = async (given: string[]) => {
    await register("acp:digest", { arguments: given, envRefs: ["MODEL_KEY"] });
    return (await grantCheck("acp:digest")).argumentsDigest;
  };
  const different = [[], [...args, "--x"], ["a b"], ["a", "b"], ["b", "a"], ["a,b"], ['a","b']];
  const all: string[] = [];
  for (const given of different) all.push(await digestsOf(given));
  assert.equal(new Set([...all, grant.argumentsDigest]).size, different.length + 1);
  assert.equal(await digestsOf(args), grant.argumentsDigest);
  for (const argumentsDigest of all) {
    await approve(profileId, { argumentsDigest });
    assert.equal(await outcome(), "arguments");
  }

  // One of an older version does not say for which arguments it was.
  const old = { envRefs: grant.envRefs, executableDigest: grant.executableDigest, grantedAt: grant.grantedAt };
  await call("host.config.update", { patch: { profileCredentialGrants: { [profileId]: old } } });
  assert.equal(await outcome(), "arguments-unknown");
  await approve(profileId, { envRefs: ["OTHER_KEY"] });
  assert.equal(await outcome(), "keys");
  await approve(profileId);
  assert.equal(await outcome(), "the-key");

  // Another program with the same name.
  const program = fakeProgram(bin, "mine", "1");
  await register("acp:program", { executable: program, envRefs: ["MODEL_KEY"] });
  await approve("acp:program");
  assert.equal((await grantCheck("acp:program")).problem, null);
  fakeProgram(bin, "mine", "2");
  assert.equal((await grantCheck("acp:program")).problem, "executable");
  // One that was approved unseen, one that can no longer be checked, over 256 MB, and one that is not installed.
  await approve("acp:program", { executableDigest: null });
  assert.equal((await grantCheck("acp:program")).problem, "executable-unknown");
  await approve("acp:program");
  const approved = fs.readFileSync(program);
  fs.truncateSync(program, 256 * 1024 * 1024 + 1);
  const big = await grantCheck("acp:program");
  assert.deepEqual([big.executableDigest, big.problem], [null, "executable-unchecked"]);
  fs.rmSync(program);
  assert.equal((await list({ profileId: "acp:program", refresh: true })).status, "not_installed");
  const start = { profileId: "acp:program", allowUnverifiedAuth: true };
  assert.deepEqual(await refused("harness.session.start", start, projectId), [
    "HARNESS_UNAVAILABLE",
    `Harness 'Mine' (${program}) is not installed`,
  ]);
  // Its approval stays, and holds again when the same program is back.
  fs.writeFileSync(program, approved, { mode: 0o755 });
  assert.equal((await grantCheck("acp:program")).problem, null);
  fs.rmSync(program);

  // Who needs no approval gets no answer about one.
  await register("acp:keyless");
  const probed = (await call("harness.profile.probe", { checkVersion: false }, undefined, clients.ws)).results;
  assert.deepEqual(
    probed.filter((r: RpcResult) => r.credentialGrant).map((r: RpcResult) => [r.profileId, r.credentialGrant.problem]),
    [
      [profileId, null],
      ["acp:digest", "missing"],
      ["acp:program", "executable-unchecked"],
    ],
  );
});

test("the approval of the keys ends with its agent, or when another command takes the ID, whichever client does it", async t => {
  const { base, dir, keychain, profileId, list, call, refused, register, grantCheck, approve, clients } =
    await modelsHost(t);
  keychain.set("MODEL_KEY", "the-key");
  const agent = { arguments: [path.join(dir, "models-agent.mjs")], envRefs: ["MODEL_KEY"] };
  await register("acp:other", agent);
  await approve("acp:other");
  const file = path.join(base, "host", "host-config.json");
  const saved = (): HostConfig => JSON.parse(fs.readFileSync(file, "utf8"));
  const granted = () => Object.keys(saved().profileCredentialGrants).sort();
  const events: HostConfig[] = [];
  clients.ipc.onAnyEvent(ev => {
    if (ev.topic === "host.config.changed") events.push(ev.payload as HostConfig);
  });
  await call("host.config.subscribe");
  /** What the clients were told since the last call, and it must be what is on disk. */
  const told = () => {
    const configs = events.splice(0);
    if (configs.length) assert.deepEqual(configs.at(-1), saved());
    return configs.map(c => Object.keys(c.profileCredentialGrants).sort());
  };
  const both = ["acp:models", "acp:other"];

  for (const client of [clients.ipc, clients.ws]) {
    const send = (more: object, id = profileId) => {
      const profile = { id, name: "Mine", executable: process.execPath, ...agent, ...more };
      return call("harness.profile.register", { profile }, undefined, client);
    };
    const remove = (id: string) => call("harness.profile.remove", { profileId: id }, undefined, client);
    /** Brings back the approved agent. */
    const again = async () => {
      await send({});
      await approve(profileId);
      told();
    };
    await again();

    // The same command keeps the approval, whatever else changes, and so does a request that is refused.
    const { revision } = saved().meta;
    await send({});
    await send({ name: "Renamed", tier: "tier-1", setupUrl: "https://example.org" });
    await send({ envRefs: ["MODEL_KEY", "NEXT_KEY"] });
    assert.equal((await grantCheck(profileId)).problem, "keys");
    // A key that is not there cannot be given: the agent still starts, with the one that is approved.
    assert.equal(labels(await list({ refresh: true }))[3], "the-key");
    await send({});
    await assert.rejects(send({ executable: "other", envRefs: [1] }));
    await assert.rejects(remove("codex"));
    for (const id of ["acp:none", "", "__proto__", "toString"]) assert.deepEqual(await remove(id), { removed: false });
    assert.equal((await grantCheck(profileId)).problem, null);
    assert.deepEqual([told(), saved().meta.revision], [[], revision]);

    // Another agent with the same ID, and even the same command, has to be approved again.
    assert.deepEqual(await remove(profileId), { removed: true });
    assert.deepEqual([told(), granted()], [[["acp:other"]], ["acp:other"]]);
    assert.equal(saved().meta.revision, revision + 1);
    await send({});
    assert.equal((await list({ refresh: true })).status, "auth_required");
    assert.deepEqual(told(), []);

    // A change ends it for good, so that going back to the approved command does not bring it back.
    for (const other of [
      { arguments: [...agent.arguments, "--x"] },
      { arguments: [] },
      { executable: "node" },
      { nativeBinary: "node" },
    ]) {
      await again();
      assert.deepEqual(granted(), both);
      await send(other);
      assert.deepEqual([told(), granted()], [[["acp:other"]], ["acp:other"]], JSON.stringify(other));
      await send({});
      assert.equal((await grantCheck(profileId)).problem, "missing");
    }
  }

  // The user takes it back and keeps the agent. Every window learns it, and the second one to ask finds none.
  for (const client of [clients.ipc, clients.ws]) {
    await register(profileId, agent);
    await approve(profileId);
    told();
    const { revision } = saved().meta;
    const revoke = (id: string) => call("harness.profile.revokeGrant", { profileId: id }, undefined, client);
    for (const id of ["codex", "acp:none", "", "__proto__", "toString"]) {
      assert.deepEqual(await revoke(id), { revoked: false });
    }
    const answers = await Promise.all([revoke(profileId), revoke(profileId)]);
    assert.deepEqual(answers, [{ revoked: true }, { revoked: false }]);
    assert.deepEqual([told(), granted(), saved().meta.revision], [[["acp:other"]], ["acp:other"], revision + 1]);
    assert.equal((await grantCheck(profileId)).problem, "missing");
    assert.equal((await list({ refresh: true })).status, "auth_required");
    // Giving it back is not for a client over WebSocket.
    const patch = { profileCredentialGrants: { [profileId]: saved().profileCredentialGrants["acp:other"] } };
    await assert.rejects(
      call("host.config.update", { patch }, undefined, clients.ws),
      (err: ServiceError) => err.failure.code === "UNAUTHORIZED",
    );
    assert.deepEqual(granted(), ["acp:other"]);
  }

  // An approval that an older version has left behind does not count for the agent that takes the ID.
  const { profileCredentialGrants } = saved();
  await call("host.config.update", {
    patch: { profileCredentialGrants: { "acp:left": profileCredentialGrants["acp:other"] } },
  });
  assert.deepEqual(granted(), ["acp:left", "acp:other"]);
  await register("acp:left", agent);
  assert.equal((await grantCheck("acp:left")).problem, "missing");
  assert.deepEqual(granted(), ["acp:other"]);

  // When the settings cannot be saved, the approved agent stays, and no other one gets its approval.
  const rename = fs.renameSync;
  const failing = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (to === file) throw new Error("The disk is full");
    rename(from, to);
  });
  syncBuiltinESMExports();
  const failed = ["SERVICE_ERROR", "The disk is full"];
  const taken = { id: "acp:other", name: "Taken", executable: process.execPath, arguments: ["--x"], envRefs: [] };
  assert.deepEqual(await refused("harness.profile.remove", { profileId: "acp:other" }), failed);
  assert.deepEqual(await refused("harness.profile.revokeGrant", { profileId: "acp:other" }), failed);
  assert.deepEqual(await refused("harness.profile.register", { profile: taken }), failed);
  failing.mock.restore();
  syncBuiltinESMExports();
  const kept = await grantCheck("acp:other");
  assert.deepEqual([kept.problem, kept.arguments], [null, agent.arguments]);
});

test("a revoked approval leaves a running session, the models and the checks as a change of the command does", async t => {
  const host = await modelsHost(t);
  const { dir, keychain, profileId, list, cached, call, register, approve, clients, projectId, harness, diagnostics } =
    host;
  keychain.set("MODEL_KEY", "the-key");
  const { diagnostics: checks } = host.server as unknown as { diagnostics: HarnessDiagnosticsStore };
  checks.recordConformance({
    profileId,
    cliVersion: null,
    executablePath: null,
    executableDigest: null,
    transport: "acp",
    accountKey: "default",
    passed: true,
    checks: [],
  });
  const agent = { arguments: [path.join(dir, "models-agent.mjs")], envRefs: ["MODEL_KEY"] };
  const start = () => call("harness.session.start", { profileId, allowUnverifiedAuth: true }, projectId);
  const configs: { [client: string]: HostConfig[] } = { ipc: [], ws: [] };
  for (const [name, client] of Object.entries(clients)) {
    client.onAnyEvent(ev => {
      if (ev.topic === "host.config.changed") configs[name]!.push(ev.payload as HostConfig);
    });
    await call("host.config.subscribe", {}, undefined, client);
  }
  /** What is left of the agent when its approval has ended in this way. */
  const after = async (end: () => Promise<unknown>) => {
    await register(profileId, agent);
    await approve(profileId);
    await list({ refresh: true });
    const { sessionId } = await start();
    const before = { models: await cached(), checks: await diagnostics() };
    for (const seen of Object.values(configs)) seen.length = 0;
    await end();
    await call("host.config.get", {}, undefined, clients.ws);
    assert.deepEqual(configs.ipc!.length, 1);
    assert.deepEqual(configs.ws, configs.ipc, "both windows have the same settings");
    const session = harness.listSessions().find(s => s.sessionId === sessionId)!;
    const left = {
      running: session.live,
      models: (await cached())[profileId],
      kept: { models: await cached(), checks: await diagnostics() },
      start: await start().then(
        () => "started",
        (err: ServiceError) => (err.failure.details as { grantProblem: string }).grantProblem,
      ),
    };
    assert.deepEqual(left.kept, before);
    assert.equal(labels(left.models)[3], "the-key");
    await harness.closeSession(sessionId);
    return [left.running, left.start];
  };
  const changed = await after(() => register(profileId, { ...agent, arguments: [...agent.arguments, "--x"] }));
  assert.deepEqual(changed, [true, "missing"]);
  for (const client of [clients.ipc, clients.ws]) {
    assert.deepEqual(await after(() => call("harness.profile.revokeGrant", { profileId }, undefined, client)), changed);
  }
});
