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
