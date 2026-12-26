// "delegate <= parent" is about the mode the parent has now: a ceiling that was lowered and raised again leaves it below
// the one it started with. What the journal records of this is in session-permission-lowered.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  defaultHostConfig,
  type HarnessProfile,
  type HostConfig,
  type PermissionMode,
  type ServiceError,
} from "../packages/contracts/src/index.ts";
import {
  BUILTIN_HARNESS_PROFILES,
  HarnessManager,
  ModelHealthStore,
  type ProfileStore,
  type StartSessionInput,
} from "../packages/harness/src/index.ts";
import { field } from "../packages/harness/src/json-field.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

/** A Codex app-server that reports the model it was asked for and fails every turn of the model "newest". */
const FAKE_CODEX = `
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("codex-cli 0.0.0-fake"); process.exit(0); }
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let model = null;
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id == null || !method) return;
  if (method === "thread/start") model = params.model ?? null;
  send({ id, result: method === "thread/start" ? { thread: { id: "th" }, model } : { turn: { id: "tu" } } });
  if (method !== "turn/start") return;
  const failed = model === "newest";
  if (!failed) send({ method: "item/agentMessage/delta", params: { delta: "OK" } });
  const error = { message: "no such model", codexErrorInfo: "modelNotFound" };
  send({ method: "turn/completed", params: { turn: failed ? { status: "failed", error } : { status: "completed" } } });
});
`;

function setup(t: { after: (fn: () => unknown) => void }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-child-mode-"));
  const codexScript = path.join(base, "codex.mjs");
  fs.writeFileSync(codexScript, FAKE_CODEX);
  const project = new Project(path.join(base, "proj"));
  const agent = (id: string, script: string): HarnessProfile => ({
    ...BUILTIN_HARNESS_PROFILES.find(p => p.id === id)!,
    executable: process.execPath,
    arguments: [script],
    envRefs: [],
  });
  const profiles = [agent("codex", codexScript), { ...agent("codex", MOCK_ACP_SCRIPT), id: "acp:mock" }];
  profiles[1].transport = "acp";
  const store = { get: (id: string) => profiles.find(p => p.id === id), list: () => profiles };
  const modelHealth = new ModelHealthStore(null);
  const policy: HostConfig = {
    ...defaultHostConfig(),
    maxPermissionCeiling: "auto",
    allowFallbackToVerifiedModel: true,
  };
  const managers: HarnessManager[] = [];
  /** A second call stands for a restart of the host: no session is live. */
  const open = () => {
    const manager = new HarnessManager(
      project,
      store as unknown as ProfileStore,
      { homeDir: base },
      { getPolicy: () => policy, modelHealth },
    );
    managers.push(manager);
    return manager;
  };
  t.after(async () => {
    for (const manager of managers) await manager.closeAll();
    project.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const manager = open();
  const setCeiling = (mode: PermissionMode) => {
    policy.maxPermissionCeiling = mode;
    manager.onPolicyCeilingChanged(mode);
  };
  return {
    project,
    policy,
    manager,
    open,
    modelHealth,
    setCeiling,
    /** What a user does who lowers the ceiling for a while. */
    lowerAndRaise: () => {
      setCeiling("supervised");
      setCeiling("auto");
    },
  };
}

const start = (manager: HarnessManager, input: Partial<StartSessionInput> = {}) =>
  manager.startSession({ profileId: "acp:mock", allowUnverifiedAuth: true, ...input });
const denied = (err: ServiceError) => err.failure?.code === "SANDBOX_DENIED";
const modeOf = (manager: HarnessManager, sessionId: string) =>
  manager.listSessions().find(s => s.sessionId === sessionId)?.permissionMode;

test("a parent that was lowered cannot start a child with the mode it had before [US-100][US-120]", async t => {
  const { project, manager, lowerAndRaise } = setup(t);
  const parent = await start(manager, { permissionMode: "auto" });
  const parentSessionId = parent.sessionId;
  const before = await start(manager, { permissionMode: "auto", parentSessionId });
  assert.equal(before.permissionMode, "auto", "a parent that was not lowered passes its mode on");

  lowerAndRaise();
  const count = project.sessions.size;
  await assert.rejects(start(manager, { permissionMode: "auto", parentSessionId }), denied);
  await assert.rejects(start(manager, { permissionMode: "auto-edit", parentSessionId }), denied);
  assert.equal(project.sessions.size, count);

  const child = await start(manager, { parentSessionId });
  assert.equal(child.permissionMode, "supervised", "the default mode");
  const other = await start(manager, { permissionMode: "auto" });
  assert.equal(other.permissionMode, "auto", "a session without a parent is limited by the ceiling only");
});

test("a child whose parent is lowered while its agent starts is refused", async t => {
  const { project, manager, lowerAndRaise } = setup(t);
  const parent = await start(manager, { permissionMode: "auto" });
  const child = start(manager, { permissionMode: "auto", parentSessionId: parent.sessionId });
  lowerAndRaise();
  await assert.rejects(child, denied);
  assert.deepEqual([...project.sessions.keys()], [parent.sessionId]);
});

test("a session that starts while the ceiling is lowered does not stay above it", async t => {
  const { project, manager, setCeiling } = setup(t);
  const session = start(manager, { permissionMode: "auto" });
  setCeiling("supervised");
  await assert.rejects(session, denied);
  assert.equal(project.sessions.size, 0);
});

test("a parent that is not live after a restart can only have a supervised child", async t => {
  const { manager, open } = setup(t);
  const { sessionId: parentSessionId } = await start(manager, { permissionMode: "auto" });
  await manager.closeAll();

  const next = open();
  await assert.rejects(
    start(next, { permissionMode: "auto", parentSessionId }),
    (err: ServiceError) => denied(err) && /not live/.test(err.message),
  );
  assert.equal((await start(next, { parentSessionId })).permissionMode, "supervised");
});

/** The modes that can be the default of the settings, from the lowest. */
const MODES = ["supervised", "auto-edit", "auto"] as const;

test("a child without a mode gets the default of the settings, but never more than its parent has", async t => {
  const { project, policy, manager } = setup(t);
  policy.maxPermissionCeiling = "full";
  const wireLogs = () => fs.readdirSync(path.join(project.dir, "streams", "harness")).length;
  for (const [rank, parentMode] of MODES.entries()) {
    const { sessionId: parentSessionId } = await start(manager, { permissionMode: parentMode });
    for (const [defaultRank, defaultMode] of MODES.entries()) {
      policy.defaultPermissionMode = defaultMode;
      const { sessionId, permissionMode } = await start(manager, { parentSessionId });
      const label = `default ${defaultMode}, parent ${parentMode}`;
      assert.equal(permissionMode, MODES[Math.min(rank, defaultRank)], label);
      assert.equal(project.sessions.get(sessionId)?.permissionMode, permissionMode, label);
      await manager.closeSession(sessionId);
    }
    // A mode that is asked for is never lowered in silence.
    const count = [project.sessions.size, wireLogs()];
    for (const permissionMode of [...MODES.slice(rank + 1), "full"] as const) {
      await assert.rejects(start(manager, { parentSessionId, permissionMode }), denied, `${permissionMode} asked`);
    }
    assert.deepEqual([project.sessions.size, wireLogs()], count, "refused before its agent was started");
  }
});

test("a child without a mode follows a parent that was lowered, and its agent is told so", async t => {
  const { policy, manager, setCeiling } = setup(t);
  policy.defaultPermissionMode = "auto";
  const { sessionId: parentSessionId } = await start(manager, { permissionMode: "auto" });
  for (const [lowered, sandbox, approvalPolicy] of [
    ["auto", "workspace-write", "never"],
    ["auto-edit", "workspace-write", "on-request"],
    ["supervised", "read-only", "on-request"],
  ] as const) {
    setCeiling(lowered);
    setCeiling("auto");
    const child = await start(manager, { profileId: "codex", parentSessionId });
    assert.equal(child.permissionMode, lowered);
    const [params] = sent(manager, child.sessionId, "thread/start");
    assert.deepEqual([field(params, "sandbox"), field(params, "approvalPolicy")], [sandbox, approvalPolicy]);
  }
});

test("a child without a mode of a parent that is not live is supervised, whatever the default", async t => {
  const { policy, manager, open } = setup(t);
  policy.defaultPermissionMode = "auto";
  const { sessionId: parentSessionId } = await start(manager);
  await manager.closeAll();
  const next = open();
  assert.equal((await start(next, { parentSessionId })).permissionMode, "supervised");
  await assert.rejects(
    start(next, { parentSessionId: "none" }),
    (err: ServiceError) => err.failure?.code === "INVALID_REQUEST" && /Unknown parent session/.test(err.message),
  );
});

test("a child without a mode whose parent changes while its agent starts never ends up above it", async t => {
  const { project, policy, manager, setCeiling } = setup(t);
  policy.defaultPermissionMode = "auto";
  const { sessionId: parentSessionId } = await start(manager);
  // Its agent has already been started with "auto".
  const tooHigh = start(manager, { parentSessionId });
  setCeiling("auto-edit");
  setCeiling("auto");
  await assert.rejects(tooHigh, denied);
  assert.equal(project.sessions.size, 1);

  const same = start(manager, { parentSessionId });
  setCeiling("auto-edit");
  assert.equal((await same).permissionMode, "auto-edit", "a ceiling that is not below its mode changes nothing");
});

test("the ceiling holds for a child without a mode, and for a session without a parent", async t => {
  const { policy, manager, setCeiling } = setup(t);
  policy.defaultPermissionMode = "auto";
  const { sessionId: parentSessionId } = await start(manager);
  setCeiling("auto-edit");
  await assert.rejects(start(manager), denied, "the default is above the ceiling now");
  assert.equal((await start(manager, { parentSessionId })).permissionMode, "auto-edit");
});

test("starting a live session again does not give it its first mode back", async t => {
  const { manager, lowerAndRaise } = setup(t);
  const input = { sessionId: "s1", permissionMode: "auto" as const };
  await start(manager, input);
  lowerAndRaise();
  await assert.rejects(start(manager, input), (err: ServiceError) => err.failure?.code === "INVALID_REQUEST");
  await assert.rejects(start(manager, { permissionMode: "auto", parentSessionId: "s1" }), denied);
  const turn = await manager.sendTurn({ sessionId: "s1", prompt: "hello", awaitCompletion: true });
  assert.ok("outcome" in turn && turn.outcome === "completed", "the live session still works");

  const twice = await Promise.allSettled([start(manager, { sessionId: "s2" }), start(manager, { sessionId: "s2" })]);
  assert.deepEqual(twice.map(r => r.status).sort(), ["fulfilled", "rejected"]);
});

test("the session list shows the mode a session has now", async t => {
  const { manager, lowerAndRaise } = setup(t);
  const { sessionId } = await start(manager, { permissionMode: "auto" });
  assert.equal(modeOf(manager, sessionId), "auto");

  lowerAndRaise();
  assert.equal(modeOf(manager, sessionId), "supervised");
});

test("the plan of a session that was lowered can be approved in that session", async t => {
  const { manager, lowerAndRaise } = setup(t);
  const { sessionId } = await start(manager, { permissionMode: "auto" });
  const turn = await manager.sendTurn({ sessionId, prompt: "change it", mode: "plan", awaitCompletion: true });
  assert.ok("proposedPlan" in turn && turn.proposedPlan);
  lowerAndRaise();
  assert.equal(manager.approvePlan(turn.proposedPlan.planId).approvalScope?.sessionId, sessionId);
});

/** The parameters of every request that the host sent to the agent with this method. */
const sent = (manager: HarnessManager, sessionId: string, method: string) =>
  manager
    .readWire(sessionId)
    .filter(r => r.direction === "out" && field(r.packet, "method") === method)
    .map(r => field(r.packet, "params"));

test("an agent restarted for another model gets the mode the session has now", async t => {
  const { manager, modelHealth, lowerAndRaise } = setup(t);
  modelHealth.recordSuccess("codex", "default", "older");
  modelHealth.recordSuccess("codex", "default", "newest");
  const { sessionId } = await start(manager, { profileId: "codex", permissionMode: "auto" });
  manager.onEvent(ev => ev.type === "turn.started" && lowerAndRaise());
  const turn = await manager.sendTurn({ sessionId, prompt: "go", awaitCompletion: true });
  assert.ok("fallbackNotice" in turn && turn.fallbackNotice);

  const policies = sent(manager, sessionId, "thread/start").map(p => [field(p, "sandbox"), field(p, "approvalPolicy")]);
  assert.deepEqual(policies, [
    ["workspace-write", "never"],
    ["read-only", "on-request"],
  ]);
});

test("Codex is told that its session was lowered", async t => {
  const { manager, setCeiling } = setup(t);
  const { sessionId } = await start(manager, { profileId: "codex", permissionMode: "auto" });
  const send = () => manager.sendTurn({ sessionId, prompt: "go", awaitCompletion: true });
  await send();
  setCeiling("auto-edit");
  await send();
  await send();
  setCeiling("supervised");
  await send();

  const overrides = sent(manager, sessionId, "turn/start").map(p => [
    field(p, "approvalPolicy"),
    field(p, "sandboxPolicy", "type"),
  ]);
  assert.deepEqual(overrides, [
    [undefined, undefined],
    ["on-request", "workspaceWrite"],
    [undefined, undefined], // An override also holds for the turns after it.
    ["on-request", "readOnly"],
  ]);
});
