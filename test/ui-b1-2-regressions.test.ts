import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureHost, HostClient } from "../apps/server/src/index.ts";
import { ThreadSessionRegistry, makeSessionKey } from "../apps/web/src/lib/sessionRegistry.ts";

test("PR-B1.2 P0: ThreadSessionRegistry isolates sessions and active turns per projectId + threadId + harness + model + permissionMode", () => {
  const reg = new ThreadSessionRegistry();
  const k1 = makeSessionKey("projA", "thread1", "codex", "", "supervised");
  const k2 = makeSessionKey("projA", "thread2", "codex", "", "supervised");
  const k3 = makeSessionKey("projB", "thread1", "codex", "", "supervised");
  const k1Pinned = makeSessionKey("projA", "thread1", "codex", "gpt-6-sol", "supervised");

  assert.notEqual(k1, k2);
  assert.notEqual(k1, k3);
  assert.notEqual(k1, k1Pinned);

  reg.setSession(k1, "sess-A-t1");
  reg.setSession(k2, "sess-A-t2");
  reg.setSession(k3, "sess-B-t1");

  // Returning to thread1 restores its exact session without disturbing thread2 or projB
  assert.equal(reg.getSession(k1), "sess-A-t1");
  assert.equal(reg.getSession(k2), "sess-A-t2");
  assert.equal(reg.getSession(k3), "sess-B-t1");

  // Active turn lookup routes deltas strictly by sessionId and turnId
  reg.setActiveTurn({
    projectId: "projA",
    threadId: "thread1",
    cardId: "card-1",
    sessionId: "sess-A-t1",
    startedAt: 1000,
    profileId: "codex",
    turnId: "turn-1",
    live: { textStart: 0, text: "" },
    awaited: true,
  });
  reg.setActiveTurn({
    projectId: "projA",
    threadId: "thread2",
    cardId: "card-2",
    sessionId: "sess-A-t2",
    startedAt: 2000,
    profileId: "codex",
    turnId: "turn-2",
    live: { textStart: 0, text: "" },
    awaited: true,
  });

  assert.equal(reg.findTurn("sess-A-t1", "turn-1")?.threadId, "thread1");
  assert.equal(reg.findTurn("sess-A-t2", "turn-2")?.threadId, "thread2");
  assert.equal(reg.findTurn("sess-A-t1", "turn-2"), undefined);
  assert.equal(reg.findTurn("unknown-sess", "turn-1"), undefined);

  // Archiving thread1 evicts only thread1's sessions. Its turn goes on, and the user can undo this
  const removed = reg.deleteByThread("projA", "thread1");
  assert.deepEqual(removed, ["sess-A-t1"]);
  assert.equal(reg.getSession(k1), undefined);
  assert.equal(reg.getSession(k2), "sess-A-t2");
  assert.equal(reg.getSession(k3), "sess-B-t1");
  assert.equal(reg.getActiveTurn("projA", "thread1")?.cardId, "card-1");
  assert.equal(reg.getActiveTurn("projA", "thread2")?.cardId, "card-2");
});

test("PR-B1.2 P0: Independent harness sessions have isolated memory (LIMA-7385-Q in session 1 -> NONE in session 2 -> LIMA-7385-Q in session 1)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-b1-2-ctx-"));
  const hostDir = path.join(tmp, "host");
  const proj1Dir = path.join(tmp, "proj1");
  const proj2Dir = path.join(tmp, "proj2");
  fs.mkdirSync(proj1Dir, { recursive: true });
  fs.mkdirSync(proj2Dir, { recursive: true });
  await ensureHost(hostDir);
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  const mockAcp = fileURLToPath(new URL("../packages/harness-conformance/src/mock-acp-agent.ts", import.meta.url));
  try {
    await client.request("harness.profile.register", {
      profile: {
        id: "acp:mock-mem",
        name: "Mock Memory ACP",
        executable: process.execPath,
        arguments: [mockAcp],
        envRefs: [],
        tier: "tier-1",
      },
    });
    const p1 = await client.request("host.projects.open", { root: proj1Dir });
    const p2 = await client.request("host.projects.open", { root: proj2Dir });

    const s1 = await client.request(
      "harness.session.start",
      { profileId: "acp:mock-mem", model: null, permissionMode: "supervised", allowUnverifiedAuth: true },
      { projectId: p1.projectId },
    );
    const s2 = await client.request(
      "harness.session.start",
      { profileId: "acp:mock-mem", model: null, permissionMode: "supervised", allowUnverifiedAuth: true },
      { projectId: p1.projectId },
    );
    const s3 = await client.request(
      "harness.session.start",
      { profileId: "acp:mock-mem", model: null, permissionMode: "supervised", allowUnverifiedAuth: true },
      { projectId: p2.projectId },
    );
    assert.notEqual(s1.sessionId, s2.sessionId);
    assert.notEqual(s1.sessionId, s3.sessionId);

    // Session 1 sets secret tag LIMA-7385-Q
    const r1 = await client.request(
      "harness.turn.send",
      { sessionId: s1.sessionId, prompt: "[MEM_SET:LIMA-7385-Q]", mode: "research", awaitCompletion: true },
      { projectId: p1.projectId },
    );
    assert.equal(r1.text!.trim(), "OK");

    // Session 2 (Thread 2 in same project) must NOT see LIMA-7385-Q
    const r2 = await client.request(
      "harness.turn.send",
      { sessionId: s2.sessionId, prompt: "[MEM_GET]", mode: "research", awaitCompletion: true },
      { projectId: p1.projectId },
    );
    assert.equal(r2.text!.trim(), "NONE");

    // Session 3 (Project 2) must NOT see LIMA-7385-Q
    const r3 = await client.request(
      "harness.turn.send",
      { sessionId: s3.sessionId, prompt: "[MEM_GET]", mode: "research", awaitCompletion: true },
      { projectId: p2.projectId },
    );
    assert.equal(r3.text!.trim(), "NONE");

    // Returning to Session 1 (Thread 1) still remembers LIMA-7385-Q
    const r1Again = await client.request(
      "harness.turn.send",
      { sessionId: s1.sessionId, prompt: "[MEM_GET]", mode: "research", awaitCompletion: true },
      { projectId: p1.projectId },
    );
    assert.equal(r1Again.text!.trim(), "LIMA-7385-Q");
  } finally {
    try {
      await client.request("host.shutdown");
    } catch {}
    client.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  }
});

test("PR-B1.2 P1: project.demo is unconditionally rejected on non-sample projects & host.sample.open reports alreadyInitialized", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-b1-2-guard-"));
  const hostDir = path.join(tmp, "host");
  const userDir = path.join(tmp, "user-research");
  fs.mkdirSync(userDir, { recursive: true });
  await ensureHost(hostDir);
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  try {
    const userProj = await client.request("host.projects.open", { root: userDir });

    // Unconditional rejection: calling project.demo with empty params {} MUST fail
    await assert.rejects(
      () => client.request("project.demo", {}, { projectId: userProj.projectId }),
      /non-sample research project/i,
    );

    const first = await client.requestByName<any>("host.sample.open", { sampleId: "oscillator" });
    assert.equal(first.alreadyInitialized, false);
    assert.equal(first.summary.attempts.length, 4);

    const second = await client.requestByName<any>("host.sample.open", { sampleId: "oscillator" });
    assert.equal(second.projectId, first.projectId);
    assert.equal(second.alreadyInitialized, true);
    assert.equal(second.summary.attempts.length, 4);
  } finally {
    try {
      await client.request("host.shutdown");
    } catch {}
    client.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  }
});

test("a session that the host lowered is filed under the mode it really has", () => {
  const reg = new ThreadSessionRegistry();
  const key = (thread: string, model: string, mode: "supervised" | "auto") =>
    makeSessionKey("projA", thread, "codex", model, mode);
  reg.setSession(key("t1", "", "auto"), "lowered");
  reg.setSession(key("t1", "org::model", "auto"), "lowered-pinned");
  reg.setSession(key("t2", "", "auto"), "lowered-too");
  reg.setSession(key("t2", "", "supervised"), "supervised");
  reg.setSession(key("t3", "", "auto"), "unknown to the host");
  assert.equal(reg.hasSessions("projA", "t1"), true);
  assert.equal(reg.hasSessions("projA", "t"), false);

  const sessions = ["lowered", "lowered-pinned", "lowered-too", "supervised"].map(sessionId => ({
    sessionId,
    permissionMode: "supervised" as const,
  }));
  reg.refileThread("projA", "t1", sessions);
  assert.equal(reg.getSession(key("t1", "", "auto")), undefined);
  assert.equal(reg.getSession(key("t1", "", "supervised")), "lowered");
  assert.equal(reg.getSession(key("t1", "org::model", "supervised")), "lowered-pinned");
  assert.equal(reg.getSession(key("t2", "", "auto")), "lowered-too", "another thread is not touched");

  reg.refileThread("projA", "t2", sessions);
  assert.equal(reg.getSession(key("t2", "", "auto")), undefined);
  assert.equal(reg.getSession(key("t2", "", "supervised")), "supervised", "the session filed there keeps its place");
  reg.refileThread("projA", "t3", sessions);
  assert.equal(reg.getSession(key("t3", "", "auto")), "unknown to the host");
});

test("a session that is not live any more is forgotten, so the next message starts another", () => {
  const reg = new ThreadSessionRegistry();
  const key = (thread: string) => makeSessionKey("projA", thread, "codex", "", "supervised");
  for (const id of ["live", "ended"]) reg.setSession(key(id), id);
  reg.setSession(key("other"), "ended");
  const sessions = ["live", "ended"].map(id => ({
    sessionId: id,
    permissionMode: "supervised" as const,
    live: id === "live",
  }));
  for (const thread of ["live", "ended"]) reg.refileThread("projA", thread, sessions);
  assert.equal(reg.getSession(key("live")), "live");
  assert.equal(reg.getSession(key("ended")), undefined);
  assert.equal(reg.getSession(key("other")), "ended", "another thread is not touched");
});
