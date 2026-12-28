// @story US-120
// A plan that the user rejects or revises while it runs allows nothing more in that turn (#206).
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentProject } from "./agent-fixture.ts";

const PROMPT = "[SLOW] [APPROVAL] change k";
const steps = [{ id: "step-1", description: "Change k only" }];

/** A session whose turn runs for its approved plan, and waits with a request of the agent. */
async function runningPlan(t: Parameters<typeof agentProject>[0]) {
  const { policy, open } = agentProject(t);
  policy.requirePlanGateForMutating = true;
  const { manager, project, start, event } = open();
  const { sessionId } = await start();
  const chat = { sessionId, threadId: "chat", taskId: "task" };
  const planned = await manager.sendTurn({ ...chat, prompt: PROMPT, mode: "plan", awaitCompletion: true });
  assert.ok("proposedPlan" in planned && planned.proposedPlan);
  const { planId } = planned.proposedPlan;
  // The plan is the prompt of its own turn, so its step makes the mock agent ask.
  manager.revisePlan(planId, [{ id: "step-1", description: "[APPROVAL] change k" }]);
  manager.approvePlan(planId, { sessionId });
  const { turnId } = await manager.sendTurn({
    ...chat,
    prompt: PROMPT,
    mutating: true,
    approvedPlanId: planId,
    awaitCompletion: false,
  });
  const asked = await event(ev => ev.type === "approval.requested" && ev.turnId === turnId && ev);
  assert.equal(project.plans.get(planId)?.status, "executing");
  return { manager, project, planId, turnId, asked, event };
}

const ended = async ({ manager, project, turnId }: Awaited<ReturnType<typeof runningPlan>>) => {
  while (manager.hasActiveTurns()) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(project.turns.get(turnId)?.outcome, "completed");
};

const CHANGES = [
  ["rejects", "rejected", "plan-gate"],
  ["revises", "pending", "plan-gate"],
  ["leaves alone", "completed", undefined],
] as const;
for (const [what, status, narrowedBy] of CHANGES) {
  test(`a plan that the user ${what} during its turn is ${status} after it`, async t => {
    const s = await runningPlan(t);
    assert.ok(!s.asked.summary.startsWith("[Plan Gate]"));
    if (what === "rejects") s.manager.rejectPlan(s.planId, "Wrong value");
    if (what === "revises") s.manager.revisePlan(s.planId, steps);
    // For the session, so that it would count for later requests too.
    s.manager.decideApproval({ approvalId: s.asked.approvalId, decision: "allow-session" });
    assert.equal(s.project.approvals.get(s.asked.approvalId)?.narrowedBy, narrowedBy);
    await ended(s);
    const plan = s.project.plans.get(s.planId)!;
    assert.deepEqual([plan.status, plan.revision], [status, what === "revises" ? 3 : 2]);
  });
}
