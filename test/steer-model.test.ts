// A message for a model that the session does not have is refused at once, and stops nothing (#206).
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentProject, failsWith } from "./agent-fixture.ts";

test("a message with another model is refused before the running turn is stopped, and does not wait", async t => {
  const { manager, project, start } = agentProject(t).open();
  const { sessionId } = await start({ model: "m1" });
  const { turnId } = await manager.sendTurn({ sessionId, prompt: "[SLOW] count", awaitCompletion: false });
  const other = { sessionId, prompt: "Derive", pinnedModel: "m2" };
  await assert.rejects(manager.steerTurn(other), failsWith("MODEL_PIN_VIOLATION"));
  await assert.rejects(manager.queueTurn(other), failsWith("MODEL_PIN_VIOLATION"));
  assert.deepEqual([manager.runningTurns().map(turn => turn.turnId), manager.queuedTurns()], [[turnId], []]);
  assert.equal(project.turns.get(turnId)?.outcome ?? null, null);

  const steered = await manager.steerTurn({ ...other, pinnedModel: "m1", awaitCompletion: true });
  assert.ok("outcome" in steered && steered.outcome === "completed");
  assert.equal(project.turns.get(turnId)?.outcome, "cancelled");
});

test("a plan whose turn is refused for its model is still approved, and not shown as executed", async t => {
  const { manager, project, start } = agentProject(t).open();
  const { sessionId } = await start({ model: "m1" });
  const chat = { sessionId, threadId: "chat", taskId: "task", prompt: "change k", awaitCompletion: true };
  const planned = await manager.sendTurn({ ...chat, mode: "plan" });
  assert.ok("proposedPlan" in planned && planned.proposedPlan);
  const { planId } = planned.proposedPlan;
  manager.approvePlan(planId, { sessionId });
  const run = { ...chat, mutating: true, approvedPlanId: planId };
  await assert.rejects(manager.sendTurn({ ...run, pinnedModel: "m2" }), failsWith("MODEL_PIN_VIOLATION"));
  assert.equal(project.plans.get(planId)?.status, "approved");
  await manager.sendTurn({ ...run, pinnedModel: "m1" });
  assert.equal(project.plans.get(planId)?.status, "completed");
});
