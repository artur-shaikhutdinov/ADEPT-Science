// Stopping a turn of Codex takes no longer than its limit, also if Codex does not answer (#206).
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentProject, CODEX } from "./agent-fixture.ts";

test("a turn that Codex does not stop is unconfirmed after the limit, and one that it stops is cancelled", async t => {
  const { manager, project, start, event } = agentProject(t).open();
  const { sessionId } = await start({ profileId: CODEX });
  const run = async (prompt: string) => {
    const { turnId } = await manager.sendTurn({ sessionId, prompt, awaitCompletion: false });
    // Codex gives the ID that it wants to be stopped with together with the answer to the start.
    await event(ev => ev.type === "turn.started" && ev.turnId === turnId);
    while (!manager.readWire(sessionId, 0, 500).some(r => r.turnId === turnId && r.direction === "in"))
      await new Promise(resolve => setTimeout(resolve, 10));
    return turnId;
  };
  const slow = await run("[SLOW] count");
  assert.equal((await manager.cancelTurn(sessionId, slow)).outcome, "cancelled");

  const stubborn = await run("[STUBBORN_SLOW] count");
  const limit = AbortSignal.timeout(5000);
  const late = new Promise<never>((_, fail) => limit.addEventListener("abort", () => fail(new Error("No limit"))));
  const stopped = await Promise.race([manager.cancelTurn(sessionId, stubborn, 200), late]);
  assert.equal(stopped.outcome, "stop_unconfirmed");
  assert.equal(project.turns.get(stubborn)?.outcome, "stop_unconfirmed");
  assert.ok(manager.readWire(sessionId, 0, 500).some(r => JSON.stringify(r.packet).includes("turn/interrupt")));
});
