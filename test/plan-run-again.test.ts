// @story US-120
// A plan that was approved but did not run is no dead end, and a client can close a session that it does not need (#206).
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentProject, failsWith } from "./agent-fixture.ts";

const TASK = { threadId: "chat", taskId: "task", prompt: "change k", awaitCompletion: true };

test("an approved plan that has not run can be approved again, also after a restart, and one that has run cannot", async t => {
  const { open, close } = agentProject(t);
  const first = open();
  const { sessionId } = await first.start();
  const planned = await first.manager.sendTurn({ ...TASK, sessionId, mode: "plan" });
  assert.ok("proposedPlan" in planned && planned.proposedPlan);
  const { planId, planDigest } = planned.proposedPlan;
  first.manager.approvePlan(planId, { sessionId });
  await close();

  const { manager, project, start } = open();
  const next = await start();
  const run = { ...TASK, sessionId: next.sessionId, mutating: true, approvedPlanId: planId };
  const again = () => manager.approvePlan(planId, { sessionId: next.sessionId, expectedDigest: planDigest });
  assert.throws(
    () => manager.approvePlan(planId, { sessionId: next.sessionId, expectedDigest: "another" }),
    failsWith("REVIEW_CONFLICT"),
  );
  assert.equal(again().approvalScope?.sessionId, next.sessionId);
  const turn = await manager.sendTurn(run);
  assert.ok("approvedPlanId" in turn && turn.approvedPlanId === planId);
  assert.equal(project.plans.get(planId)?.status, "completed");
  assert.throws(again, failsWith("REVIEW_CONFLICT"));
});

test("only a session without work is closed", async t => {
  const { manager, start } = agentProject(t).open();
  const { sessionId } = await start();
  const live = () => manager.listSessions().find(s => s.sessionId === sessionId)?.live;
  const { turnId } = await manager.sendTurn({ sessionId, prompt: "[SLOW] count", awaitCompletion: false });
  await assert.rejects(manager.closeIdleSession(sessionId), failsWith("ATTEMPT_ACTIVE"));
  await manager.cancelTurn(sessionId, turnId);
  assert.equal(live(), true);
  assert.deepEqual(await manager.closeIdleSession(sessionId), { closed: true });
  assert.equal(live(), false);
  assert.deepEqual(await manager.closeIdleSession(sessionId), { closed: false });
});
