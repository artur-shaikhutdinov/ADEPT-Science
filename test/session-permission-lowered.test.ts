// @story US-100, US-120
// The journal records that a session was lowered (SessionPermissionLowered), so the lower mode also holds after a restart.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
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
  type ProfileStore,
  type StartSessionInput,
} from "../packages/harness/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

type TestContext = { after: (fn: () => unknown) => void };
type Runtime = { project: Project; manager: HarnessManager };

const profile: HarnessProfile = {
  ...BUILTIN_HARNESS_PROFILES.find(p => p.id === "codex")!,
  id: "acp:mock",
  transport: "acp",
  executable: process.execPath,
  arguments: [MOCK_ACP_SCRIPT],
  envRefs: [],
};

function setup(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-lowered-"));
  const root = path.join(base, "proj");
  const policy: HostConfig = { ...defaultHostConfig(), maxPermissionCeiling: "auto" };
  let current: Runtime | null = null;
  const close = async () => {
    await current?.manager.closeAll();
    current?.project.close();
    current = null;
  };
  t.after(async () => {
    await close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  return {
    adeptDir: path.join(root, ".adept"),
    policy,
    close,
    open: (): Runtime => {
      const store = { get: (id: string) => (id === profile.id ? profile : undefined), list: () => [profile] };
      const project = new Project(root);
      const manager = new HarnessManager(
        project,
        store as unknown as ProfileStore,
        { homeDir: base },
        { getPolicy: () => policy },
      );
      current = { project, manager };
      return current;
    },
    /** What a user does who lowers the ceiling for a while. */
    lowerAndRaise: () => {
      for (const mode of ["supervised", "auto"] as const) {
        policy.maxPermissionCeiling = mode;
        current!.manager.onPolicyCeilingChanged(mode);
      }
    },
  };
}

const start = (manager: HarnessManager, input: Partial<StartSessionInput> = {}) =>
  manager.startSession({ profileId: profile.id, allowUnverifiedAuth: true, ...input });
const failsWith = (code: string) => (err: ServiceError) => err.failure?.code === code;
const modeOf = (manager: HarnessManager, sessionId: string) =>
  manager.listSessions().find(s => s.sessionId === sessionId)?.permissionMode;
const recorded = (project: Project) =>
  project.events.filter(e => e.type === "SessionPermissionLowered").map(e => [e.data.sessionId, e.data.mode]);

/** The event that starts a session, without an agent. */
const seedSession = (project: Project, sessionId: string, permissionMode: PermissionMode, parentSessionId?: string) =>
  project.commit({
    requestId: `session/${sessionId}/start`,
    type: "SessionStarted",
    data: { sessionId, profileId: profile.id, permissionMode, ...(parentSessionId ? { parentSessionId } : {}) },
  });
const lower = (project: Project, data: Record<string, unknown>) =>
  project.commit({
    requestId: `lower/${project.events.length}`,
    type: "SessionPermissionLowered",
    data: { reason: "test", ...data },
  });

test("a session that was lowered is still lowered after a restart", async t => {
  const { open, close, lowerAndRaise } = setup(t);
  const first = open();
  const { sessionId } = await start(first.manager, { permissionMode: "auto" });
  const other = await start(first.manager, { permissionMode: "supervised" });
  lowerAndRaise();
  assert.deepEqual(recorded(first.project), [[sessionId, "supervised"]], "one event, for the session that was lowered");
  await close();

  const { project, manager } = open();
  assert.equal(modeOf(manager, sessionId), "supervised");
  assert.equal(modeOf(manager, other.sessionId), "supervised");
  await assert.rejects(
    start(manager, { permissionMode: "auto", parentSessionId: sessionId }),
    failsWith("SANDBOX_DENIED"),
  );
  assert.throws(() => seedSession(project, "child", "auto", sessionId), failsWith("SANDBOX_DENIED"));
  assert.equal((await start(manager, { parentSessionId: sessionId })).permissionMode, "supervised");
  await assert.rejects(start(manager, { sessionId, permissionMode: "auto" }), failsWith("SANDBOX_DENIED"));
});

test("the plan of a session that was lowered does not go to a session with its first mode after a restart", async t => {
  const { open, close, lowerAndRaise } = setup(t);
  const first = open();
  const { sessionId } = await start(first.manager, { permissionMode: "auto" });
  const turn = await first.manager.sendTurn({ sessionId, prompt: "change it", mode: "plan", awaitCompletion: true });
  assert.ok("proposedPlan" in turn && turn.proposedPlan);
  const { planId } = turn.proposedPlan;
  lowerAndRaise();
  await close();

  const { manager } = open();
  const auto = await start(manager, { permissionMode: "auto" });
  assert.throws(() => manager.approvePlan(planId, { sessionId: auto.sessionId }), failsWith("REVIEW_CONFLICT"));
  const supervised = await start(manager);
  const approved = manager.approvePlan(planId, { sessionId: supervised.sessionId });
  assert.equal(approved.approvalScope?.sessionId, supervised.sessionId);
  // The window counts on this if the turn of the plan was refused, or the answer to the approval was lost (#206).
  assert.throws(() => manager.approvePlan(planId, { sessionId: auto.sessionId }), failsWith("REVIEW_CONFLICT"));
  assert.equal(manager.approvePlan(planId, { sessionId: supervised.sessionId }).status, "approved");
});

test("a lowering that the queue finds is recorded too", async t => {
  const { open, policy } = setup(t);
  const { project, manager } = open();
  const { sessionId } = await start(manager, { permissionMode: "auto" });
  const queued = new Promise<void>(resolve => {
    let completed = 0;
    manager.onEvent(ev => {
      // The ceiling changes without a call to the manager.
      if (ev.type === "turn.started") policy.maxPermissionCeiling = "supervised";
      if (ev.type === "turn.completed" && ++completed === 2) resolve();
    });
  });
  await manager.sendTurn({ sessionId, prompt: "one", awaitCompletion: false });
  await manager.queueTurn({ sessionId, prompt: "two" });
  await queued;
  assert.deepEqual(recorded(project), [[sessionId, "supervised"]]);
});

test("the event only lowers a known session", t => {
  const { open } = setup(t);
  const { project } = open();
  seedSession(project, "s1", "auto-edit");
  const refused: Array<Record<string, unknown>> = [
    { sessionId: "s1", mode: "full" },
    { sessionId: "s1", mode: "auto" },
    { sessionId: "s1", mode: "auto-edit" },
    { sessionId: "s1", mode: "none" },
    { sessionId: "s1" },
    { sessionId: "s1", mode: "supervised", reason: "" },
    { sessionId: "s2", mode: "supervised" },
    { mode: "supervised" },
  ];
  for (const data of refused) {
    assert.throws(() => lower(project, data), failsWith("INVALID_REQUEST"), JSON.stringify(data));
  }
  assert.equal(project.events.length, 1);
  lower(project, { sessionId: "s1", mode: "supervised" });
  assert.equal(project.sessions.get("s1")?.permissionMode, "supervised");
  assert.throws(() => lower(project, { sessionId: "s1", mode: "auto-edit" }), failsWith("INVALID_REQUEST"));
});

test("every way to open the project gives the lower mode", async t => {
  const { adeptDir, open, close } = setup(t);
  const file = (name: string) => path.join(adeptDir, name);
  const caches = ["snapshot-head.json", "index.sqlite"];
  let { project } = open();
  seedSession(project, "parent", "auto");
  seedSession(project, "child", "auto", "parent"); // Started before the parent was lowered: it stays valid.
  await close();
  for (const name of caches) fs.copyFileSync(file(name), file(name) + ".before");
  ({ project } = open());
  lower(project, { sessionId: "parent", mode: "supervised" });
  await close();

  const reopen = async (how: string, warmStartMethod: string, replayed: number) => {
    ({ project } = open());
    assert.deepEqual([project.warmStartMethod, project.replayedIntoIndex], [warmStartMethod, replayed], how);
    const modes = ["parent", "child"].map(id => project.sessions.get(id)?.permissionMode);
    assert.deepEqual(modes, ["supervised", "auto"], how);
    await close();
  };
  await reopen("snapshot with the event", "snapshot-delta", 0);
  for (const name of caches) fs.copyFileSync(file(name) + ".before", file(name));
  await reopen("snapshot from before the event", "snapshot-delta", 1);
  fs.rmSync(file("snapshot-head.json"));
  await reopen("no snapshot", "full-replay", 0);
  for (const name of caches) fs.rmSync(file(name));
  await reopen("no snapshot and no index", "full-replay", 3);
});

test("a journal without the event still opens, and its sessions keep the mode they started with", async t => {
  const { open, close } = setup(t);
  seedSession(open().project, "old", "auto");
  await close();
  const { manager } = open();
  assert.equal(modeOf(manager, "old"), "auto");
  // The older build may have lowered it without a record.
  await assert.rejects(
    start(manager, { permissionMode: "auto", parentSessionId: "old" }),
    (err: ServiceError) => failsWith("SANDBOX_DENIED")(err) && /not live/.test(err.message),
  );
  assert.equal((await start(manager, { parentSessionId: "old" })).permissionMode, "supervised");
});

test("a failed journal write leaves no session above the new ceiling", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-lowered-host-"));
  const hostDir = path.join(base, "host");
  // The disk of the first project fails when the event is written.
  const failing = path.join(base, "failing");
  const projects: Project[] = [];
  const server = new HostServer(
    hostDir,
    {},
    {
      projectFactory: root => {
        const project = new Project(root, (_boundary, type) => {
          if (root === failing && type === "SessionPermissionLowered") throw Error("disk full");
        });
        projects.push(project);
        return project;
      },
    },
  );
  await server.listen();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  t.after(async () => {
    client.close();
    await server.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const setCeiling = (mode: PermissionMode) =>
    client.request("host.config.update", { patch: { maxPermissionCeiling: mode } });
  await client.request("harness.profile.register", { profile: { ...profile, builtin: false } });
  await setCeiling("auto");

  const sessions: Array<{ projectId: string; sessionId: string }> = [];
  for (const root of [failing, failing, path.join(base, "healthy")]) {
    const { projectId } = await client.request("host.projects.open", { root });
    const { sessionId } = await client.request(
      "harness.session.start",
      { profileId: profile.id, permissionMode: "auto", allowUnverifiedAuth: true },
      { projectId },
    );
    sessions.push({ projectId, sessionId });
  }

  const config = await setCeiling("supervised");
  assert.equal(config.maxPermissionCeiling, "supervised", "the ceiling is saved, so the update succeeds");
  await setCeiling("auto");
  for (const { projectId, sessionId } of sessions) {
    const { sessions: list } = await client.request("harness.session.list", {}, { projectId });
    assert.equal(list.find(s => s.sessionId === sessionId)?.permissionMode, "supervised");
  }
  const send = ({ projectId, sessionId }: (typeof sessions)[number]) =>
    client.request("harness.turn.send", { sessionId, prompt: "go", awaitCompletion: true }, { projectId });
  await assert.rejects(send(sessions[0]), failsWith("RECOVERY_REQUIRED"));
  await send(sessions[2]);
  assert.deepEqual(recorded(projects[1]), [[sessions[2].sessionId, "supervised"]]);
});
