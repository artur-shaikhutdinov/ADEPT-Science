import { test } from "node:test";
import assert from "node:assert/strict";
import { scienceAccess, revokeScienceAccess } from "../packages/harness/src/mcp-access.ts";
import { sessionGuard } from "../packages/science/src/mcp-guard.ts";

test("MCP access is bound to one exact session, expires on close and rotates on resume", async t => {
  const scope = { projectId: "P", threadId: "T", sessionId: "S", parentSessionId: "D", worktreeId: "W" };
  const transport = {};
  t.after(() => revokeScienceAccess(transport));
  let current = true;
  const grant = await scienceAccess(transport, scope, () => current);
  for (const k of Object.keys(scope)) {
    await assert.rejects(sessionGuard({ ...grant, ADEPT_MCP_SCOPE: JSON.stringify({ ...scope, [k]: "other" }) }));
  }
  const env = { ...grant };
  const check = await sessionGuard(env);
  assert.deepEqual(env, {});
  await Promise.all([check(), check()]);
  await assert.rejects(sessionGuard({ ...grant }));
  current = false;
  await assert.rejects(check());
  const next = await scienceAccess(transport, scope, () => true);
  assert.notEqual(next.ADEPT_MCP_TOKEN, grant.ADEPT_MCP_TOKEN);
  await assert.rejects(sessionGuard({ ...next, ADEPT_MCP_TOKEN: grant.ADEPT_MCP_TOKEN }));
  const resumed = await sessionGuard(next);
  await resumed();
  revokeScienceAccess(transport);
  await assert.rejects(resumed());
  await assert.rejects(sessionGuard({}));
});
