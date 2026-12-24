// "delegate <= parent" is about the mode the parent has now. The journal keeps the mode it started with, and a ceiling
// that was lowered and raised again leaves the parent below it.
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
  /** A second call stands for a restart of the host: the journal is the same, no session is live. */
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

test("a parent that was lowered cannot start a child with the mode it had before", async t => {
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

test("after a restart the parent's mode is unknown, so its child can only be supervised", async t => {
  const { manager, open, lowerAndRaise } = setup(t);
  const { sessionId: parentSessionId } = await start(manager, { permissionMode: "auto" });
  lowerAndRaise();
  await manager.closeAll();

  const next = open();
  await assert.rejects(
    start(next, { permissionMode: "auto", parentSessionId }),
    (err: ServiceError) => denied(err) && /not live/.test(err.message),
  );
  assert.equal((await start(next, { parentSessionId })).permissionMode, "supervised");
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
  const { project, manager, lowerAndRaise } = setup(t);
  const { sessionId } = await start(manager, { permissionMode: "auto" });
  assert.equal(modeOf(manager, sessionId), "auto");

  lowerAndRaise();
  assert.equal(modeOf(manager, sessionId), "supervised");
  assert.equal(project.sessions.get(sessionId)?.permissionMode, "auto", "the journal is unchanged");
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
