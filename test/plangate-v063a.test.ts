import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { InboxItem, ProposedPlan } from "../packages/contracts/src/index.ts";
import { InMemoryKeychainBackend } from "../packages/harness/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function setupMockAcpHost() {
  const hostDir = makeTempDir("adept-v063a-host-");
  const projDir = makeTempDir("adept-v063a-proj-");
  const keychain = new InMemoryKeychainBackend();
  const server = new HostServer(hostDir, {}, { keychain });
  await server.listen();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  await client.request("harness.profile.register", {
    profile: {
      id: "acp:plangate-mock",
      name: "PlanGate Mock ACP",
      executable: process.execPath,
      arguments: [MOCK_ACP_SCRIPT],
      envRefs: [],
      tier: "experimental",
    },
  });
  const opened = (await client.request("host.projects.open", { root: projDir })) as { projectId: string };
  const sess = (await client.request(
    "harness.session.start",
    {
      profileId: "acp:plangate-mock",
      permissionMode: "supervised",
      allowUnverifiedAuth: true,
    },
    { projectId: opened.projectId },
  )) as { sessionId: string };

  return {
    hostDir,
    projDir,
    server,
    client,
    projectId: opened.projectId,
    sessionId: sess.sessionId,
    cleanup: async () => {
      try {
        client.close();
      } catch {}
      try {
        await server.close();
      } catch {}
      try {
        fs.rmSync(hostDir, { recursive: true, force: true });
      } catch {}
      try {
        fs.rmSync(projDir, { recursive: true, force: true });
      } catch {}
    },
  };
}

test("V-06.3-A Scenario #14: approving Plan P1 for task-1 does NOT authorize unrelated task-2", async () => {
  const env = await setupMockAcpHost();
  try {
    // Task 1: mutating turn without approved plan -> gated to plan proposal
    const t1PlanTurn = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-1",
        taskId: "task-1",
        prompt: "Update oscillator parameters in experiment.py",
        mode: "research",
        mutating: true,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan; text: string };

    assert.ok(t1PlanTurn.proposedPlan, "Mutating turn without approved plan must produce a ProposedPlan");
    const p1 = t1PlanTurn.proposedPlan!;
    assert.equal(p1.status, "pending");
    assert.equal(p1.revision, 1);
    assert.equal(p1.taskId, "task-1");
    assert.equal(p1.threadId, "thread-1");
    assert.ok(p1.planDigest && p1.planDigest.length === 64, "Plan must carry SHA-256 planDigest");

    // Pending plan must surface in Needs You inbox
    const inboxBefore = (await env.client.request("host.inbox.list", {})) as { items: InboxItem[] };
    const planInboxItem = inboxBefore.items.find(i => i.kind === "plan" && i.payload?.planId === p1.planId);
    assert.ok(planInboxItem, "Pending plan must appear in Needs You inbox");
    assert.equal(planInboxItem!.targetThreadId, "thread-1");

    // Approve P1
    const approvedP1 = (await env.client.request(
      "harness.plan.approve",
      {
        planId: p1.planId,
        expectedRevision: 1,
        expectedDigest: p1.planDigest,
      },
      { projectId: env.projectId },
    )) as ProposedPlan;
    assert.equal(approvedP1.status, "approved");
    assert.ok(approvedP1.approvalScope, "Approved plan must carry PlanApprovalScope");
    assert.equal(approvedP1.approvalScope!.taskId, "task-1");

    // Unrelated Task 2 in the SAME session trying to piggyback on P1 -> MUST be gated to plan mode!
    const t2Piggyback = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-1",
        taskId: "task-2",
        prompt: "Delete unrelated dataset files",
        mode: "research",
        mutating: true,
        approvedPlanId: p1.planId,
        approvedPlanRevision: 1,
        approvedPlanDigest: p1.planDigest,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan; approvedPlanId?: string };

    assert.ok(t2Piggyback.proposedPlan, "Unrelated task-2 must NOT be authorized by task-1 approval");
    assert.equal(t2Piggyback.approvedPlanId, undefined);

    // Cross-thread attempt using P1 in thread-2 -> MUST also be gated!
    const crossThread = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-2",
        taskId: "task-1",
        prompt: "Cross-thread replay of task-1",
        mode: "research",
        mutating: true,
        approvedPlanId: p1.planId,
        approvedPlanRevision: 1,
        approvedPlanDigest: p1.planDigest,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan; approvedPlanId?: string };

    assert.ok(crossThread.proposedPlan, "Cross-thread turn must NOT be authorized by thread-1 plan approval");
    assert.equal(crossThread.approvedPlanId, undefined);

    // Legitimate Task 1 execution with matching scope -> SUCCEEDS without re-proposing plan
    const t1Exec = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-1",
        taskId: "task-1",
        prompt: "Update oscillator parameters in experiment.py",
        mode: "research",
        mutating: true,
        approvedPlanId: p1.planId,
        approvedPlanRevision: 1,
        approvedPlanDigest: p1.planDigest,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan; approvedPlanId?: string; outcome: string };

    assert.equal(t1Exec.outcome, "completed");
    assert.equal(t1Exec.proposedPlan, undefined, "Approved task-1 execution must not re-propose a plan");
    assert.equal(t1Exec.approvedPlanId, p1.planId);

    // After completion, P1 is marked 'completed' and CANNOT be reused
    const plansAfter = (await env.client.request("harness.plan.list", {}, { projectId: env.projectId })) as {
      plans: ProposedPlan[];
    };
    const finalP1 = plansAfter.plans.find(x => x.planId === p1.planId);
    assert.equal(finalP1?.status, "completed");

    const reuseAttempt = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-1",
        taskId: "task-1",
        prompt: "Replay completed P1",
        mode: "research",
        mutating: true,
        approvedPlanId: p1.planId,
        approvedPlanRevision: 1,
        approvedPlanDigest: p1.planDigest,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan; approvedPlanId?: string };

    assert.ok(reuseAttempt.proposedPlan, "Completed plan must not be reusable for subsequent mutating turns");
    assert.equal(reuseAttempt.approvedPlanId, undefined);
  } finally {
    await env.cleanup();
  }
});

test("V-06.3-A Scenario #15: revising a plan increments revision, changes digest, and invalidates prior approval", async () => {
  const env = await setupMockAcpHost();
  try {
    const turn = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-rev",
        taskId: "task-rev",
        prompt: "Refactor numerical solver",
        mode: "research",
        mutating: true,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan };
    const p1 = turn.proposedPlan!;
    assert.equal(p1.revision, 1);

    // Approve rev 1
    const approved1 = (await env.client.request(
      "harness.plan.approve",
      { planId: p1.planId, expectedRevision: 1, expectedDigest: p1.planDigest },
      { projectId: env.projectId },
    )) as ProposedPlan;
    assert.equal(approved1.status, "approved");

    // Revise plan -> rev 2, new digest, status resets to pending, approvalScope cleared
    const revised = (await env.client.request(
      "harness.plan.revise",
      {
        planId: p1.planId,
        steps: [
          { id: "step-1", description: "Extract RK4 integrator into solver.py" },
          { id: "step-2", description: "Add Pint unit verification check" },
        ],
        summary: "Revised solver refactoring plan",
      },
      { projectId: env.projectId },
    )) as ProposedPlan;

    assert.equal(revised.revision, 2);
    assert.notEqual(revised.planDigest, p1.planDigest, "Revised plan must produce a new SHA-256 planDigest");
    assert.equal(revised.status, "pending");
    assert.equal(revised.approvalScope, undefined);

    // Executing with stale rev 1 approval MUST be blocked (gated back to plan mode)
    const staleExec = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-rev",
        taskId: "task-rev",
        prompt: "Refactor numerical solver",
        mode: "research",
        mutating: true,
        approvedPlanId: p1.planId,
        approvedPlanRevision: 1,
        approvedPlanDigest: p1.planDigest,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan; approvedPlanId?: string };

    assert.ok(staleExec.proposedPlan, "Stale rev-1 approval must not authorize execution after plan revision");
    assert.equal(staleExec.approvedPlanId, undefined);

    // Approving with stale expectedRevision=1 MUST fail with REVIEW_CONFLICT
    await assert.rejects(
      () =>
        env.client.request(
          "harness.plan.approve",
          { planId: p1.planId, expectedRevision: 1 },
          { projectId: env.projectId },
        ),
      /revision mismatch/i,
    );

    // Approving rev 2 and executing with rev 2 SUCCEEDS
    const approved2 = (await env.client.request(
      "harness.plan.approve",
      { planId: p1.planId, expectedRevision: 2, expectedDigest: revised.planDigest },
      { projectId: env.projectId },
    )) as ProposedPlan;
    assert.equal(approved2.status, "approved");
    assert.equal(approved2.approvalScope?.revision, 2);

    const exec2 = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-rev",
        taskId: "task-rev",
        prompt: "Refactor numerical solver",
        mode: "research",
        mutating: true,
        approvedPlanId: p1.planId,
        approvedPlanRevision: 2,
        approvedPlanDigest: revised.planDigest,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan; approvedPlanId?: string; outcome: string };

    assert.equal(exec2.outcome, "completed");
    assert.equal(exec2.approvedPlanId, p1.planId);
  } finally {
    await env.cleanup();
  }
});

test("V-06.3-A: PlanProposed and PlanDecided persist across project reopen and surface pending plans in inbox", async () => {
  const env = await setupMockAcpHost();
  const projDir = env.projDir;
  let planId = "";
  try {
    const turn = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-persist",
        taskId: "task-persist",
        prompt: "Persist plan in journal",
        mode: "research",
        mutating: true,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan };
    assert.ok(turn.proposedPlan);
    planId = turn.proposedPlan!.planId;
  } finally {
    try {
      env.client.close();
    } catch {}
    await env.server.close();
  }

    // Reopen project directly from disk and verify full journal replay + inbox
  const reopened = new Project(projDir);
  try {
    const storedPlan = reopened.plans.get(planId);
    assert.ok(storedPlan, "PlanProposed must survive project close & reopen");
    assert.equal(storedPlan!.status, "pending");
    assert.equal(storedPlan!.threadId, "thread-persist");
    assert.equal(storedPlan!.taskId, "task-persist");
    assert.equal(storedPlan!.taskPrompt, "Persist plan in journal");
    assert.ok(storedPlan!.taskPromptDigest && storedPlan!.taskPromptDigest.length === 64);
    assert.ok(Array.isArray(storedPlan!.revisions) && storedPlan!.revisions.length === 1);

    const inbox = reopened.pendingInboxItems();
    assert.ok(
      inbox.some(i => i.kind === "plan" && i.payload?.planId === planId),
      "Reopened project must still surface pending plan in Needs You inbox",
    );
  } finally {
    reopened.close();
    fs.rmSync(env.hostDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test("V-06.3-A.1 P0: modified task content (same taskId or missing taskId) cannot reuse approval; language directive does not break canonical task digest", async () => {
  const env = await setupMockAcpHost();
  try {
    const t1 = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-p0",
        taskId: "task-p0",
        prompt: "Update stiffness k=9 in oscillator.py",
        agentLang: "en",
        mode: "research",
        mutating: true,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan };
    assert.ok(t1.proposedPlan);
    const p1 = t1.proposedPlan!;
    assert.equal(p1.taskPrompt, "Update stiffness k=9 in oscillator.py");

    const approved = (await env.client.request(
      "harness.plan.approve",
      { planId: p1.planId, expectedRevision: 1, expectedDigest: p1.planDigest },
      { projectId: env.projectId },
    )) as ProposedPlan;
    assert.equal(approved.status, "approved");

    // 1. Modified task content with SAME taskId -> MUST NOT execute, gated to new plan!
    const modifiedSameTaskId = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-p0",
        taskId: "task-p0",
        prompt: "Delete all results in .adept directory",
        mode: "research",
        mutating: true,
        approvedPlanId: p1.planId,
        approvedPlanRevision: 1,
        approvedPlanDigest: p1.planDigest,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan; approvedPlanId?: string };
    assert.ok(modifiedSameTaskId.proposedPlan, "Modified prompt with same taskId must be gated to a new plan");
    assert.equal(modifiedSameTaskId.approvedPlanId, undefined);

    // 2. Modified task content WITHOUT taskId -> MUST NOT execute!
    const modifiedNoTaskId = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-p0",
        prompt: "Delete all results in .adept directory",
        mode: "research",
        mutating: true,
        approvedPlanId: p1.planId,
        approvedPlanRevision: 1,
        approvedPlanDigest: p1.planDigest,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan; approvedPlanId?: string };
    assert.ok(modifiedNoTaskId.proposedPlan, "Modified prompt without taskId must be gated");
    assert.equal(modifiedNoTaskId.approvedPlanId, undefined);

    // 3. IDENTICAL task content WITHOUT taskId -> MUST NOT execute (taskId is mandatory)!
    const samePromptNoTaskId = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-p0",
        prompt: "Update stiffness k=9 in oscillator.py",
        mode: "research",
        mutating: true,
        approvedPlanId: p1.planId,
        approvedPlanRevision: 1,
        approvedPlanDigest: p1.planDigest,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan; approvedPlanId?: string };
    assert.ok(samePromptNoTaskId.proposedPlan, "Missing taskId must fail closed even when prompt matches");
    assert.equal(samePromptNoTaskId.approvedPlanId, undefined);

    // 4. IDENTICAL task content + matching taskId + DIFFERENT agentLang (en -> ru) -> MUST execute!
    const execDifferentLang = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-p0",
        taskId: "task-p0",
        prompt: "Update stiffness k=9 in oscillator.py",
        agentLang: "ru",
        mode: "research",
        mutating: true,
        approvedPlanId: p1.planId,
        approvedPlanRevision: 1,
        approvedPlanDigest: p1.planDigest,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan; approvedPlanId?: string; outcome: string };
    assert.equal(execDifferentLang.outcome, "completed");
    assert.equal(execDifferentLang.approvedPlanId, p1.planId, "Canonical task digest must ignore language directive wrapper");
    assert.equal(execDifferentLang.proposedPlan, undefined);
  } finally {
    await env.cleanup();
  }
});

test("V-06.3-A.1 P1: live host.inbox.subscribe pushes Needs You transitions 0 -> 1 -> 0 -> 1 -> 1 -> 0 without polling or restart", async () => {
  const env = await setupMockAcpHost();
  try {
    const observedCounts: number[] = [];
    env.client.onAnyEvent(ev => {
      if (ev.topic === "host.inbox") {
        const items = Array.isArray((ev.payload as any)?.items) ? (ev.payload as any).items : [];
        observedCounts.push(items.length);
      }
    });
    const sub = (await env.client.request("host.inbox.subscribe", {})) as { items: InboxItem[] };
    assert.equal(sub.items.length, 0, "Initial Needs You count must be 0");

    // 1. Create P1 -> Needs You pushes 1
    const t1 = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-live",
        taskId: "task-live-1",
        prompt: "Task 1",
        mode: "research",
        mutating: true,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan };
    const p1 = t1.proposedPlan!;
    await new Promise(r => setTimeout(r, 60));
    assert.equal(observedCounts.at(-1), 1, "Creating P1 must push Needs You count 1");

    // 2. Approve P1 -> Needs You pushes 0
    await env.client.request("harness.plan.approve", { planId: p1.planId }, { projectId: env.projectId });
    await new Promise(r => setTimeout(r, 60));
    assert.equal(observedCounts.at(-1), 0, "Approving P1 must push Needs You count 0");

    // 3. Create P2 -> Needs You pushes 1
    const t2 = (await env.client.request(
      "harness.turn.send",
      {
        sessionId: env.sessionId,
        threadId: "thread-live",
        taskId: "task-live-2",
        prompt: "Task 2",
        mode: "research",
        mutating: true,
        awaitCompletion: true,
      },
      { projectId: env.projectId },
    )) as { proposedPlan?: ProposedPlan };
    const p2 = t2.proposedPlan!;
    await new Promise(r => setTimeout(r, 60));
    assert.equal(observedCounts.at(-1), 1, "Creating P2 must push Needs You count 1");

    // 4. Revise P2 -> Needs You remains 1 (pushed) and revisions[] has 2 entries
    const p2Rev2 = (await env.client.request(
      "harness.plan.revise",
      {
        planId: p2.planId,
        steps: [
          { id: "step-1", description: "Updated step A" },
          { id: "step-2", description: "Updated step B" },
        ],
      },
      { projectId: env.projectId },
    )) as ProposedPlan;
    assert.equal(p2Rev2.revision, 2);
    assert.equal(p2Rev2.revisions?.length, 2);
    await new Promise(r => setTimeout(r, 60));
    assert.equal(observedCounts.at(-1), 1, "Revising P2 must keep Needs You count at 1");

    // 5. Reject P2 -> Needs You pushes 0
    const p2Rej = (await env.client.request(
      "harness.plan.reject",
      { planId: p2.planId, reason: "Not needed" },
      { projectId: env.projectId },
    )) as ProposedPlan;
    assert.equal(p2Rej.status, "rejected");
    assert.ok(p2Rej.decidedBy, "Rejected plan must record decidedBy");
    await new Promise(r => setTimeout(r, 60));
    assert.equal(observedCounts.at(-1), 0, "Rejecting P2 must push Needs You count 0");
  } finally {
    await env.cleanup();
  }
});
