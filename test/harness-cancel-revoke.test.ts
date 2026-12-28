// @story US-108, US-120
// How the harness manager ends a turn and an approval: cancelTurn and the revocations of the host.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultHostConfig, type HarnessProfile } from "../packages/contracts/src/index.ts";
import { BUILTIN_HARNESS_PROFILES, HarnessManager, type ProfileStore } from "../packages/harness/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

function setup(t: { after: (fn: () => unknown) => void }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-cancel-revoke-"));
  const root = path.join(base, "proj");
  const profile: HarnessProfile = {
    ...BUILTIN_HARNESS_PROFILES.find(p => p.id === "codex")!,
    id: "acp:mock",
    transport: "acp",
    executable: process.execPath,
    arguments: [MOCK_ACP_SCRIPT],
    envRefs: [],
  };
  const store = { get: (id: string) => (id === profile.id ? profile : undefined), list: () => [profile] };
  const project = new Project(root);
  const manager = new HarnessManager(
    project,
    store as unknown as ProfileStore,
    { homeDir: base },
    { getPolicy: () => defaultHostConfig() },
  );
  const close = async () => {
    await manager.closeAll();
    project.close();
  };
  t.after(async () => {
    await close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const start = async () =>
    (await manager.startSession({ profileId: profile.id, allowUnverifiedAuth: true })).sessionId;
  return { root, manager, start, close };
}

test("cancelTurn leaves no timer behind when the turn ends in time", async t => {
  const { manager, start } = setup(t);
  const sessionId = await start();
  await manager.sendTurn({ sessionId, prompt: "[SLOW] count", awaitCompletion: false });

  const limit = 7_654;
  const setTimer = globalThis.setTimeout;
  const left = new Set<unknown>();
  t.mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number) => {
    const timer = setTimer(fn, ms);
    if (ms === limit) left.add(timer);
    return timer;
  }) as typeof setTimeout);
  const clearTimer = globalThis.clearTimeout;
  t.mock.method(globalThis, "clearTimeout", (timer?: NodeJS.Timeout) => {
    left.delete(timer);
    clearTimer(timer);
  });
  const { outcome } = await manager.cancelTurn(sessionId, undefined, limit);
  t.mock.restoreAll();
  const running = left.size;
  for (const timer of left) clearTimer(timer as NodeJS.Timeout);
  assert.equal(outcome, "cancelled");
  assert.equal(running, 0);
});

test("a client cannot stop a revocation of the host by using its request ID first", async t => {
  const { root, manager, start, close } = setup(t);
  /** Starts a turn that waits for an approval. */
  const ask = async () => {
    const sessionId = await start();
    const asked = new Promise<string>(resolve => {
      const off = manager.onEvent(ev => {
        if (ev.type !== "approval.requested" || ev.sessionId !== sessionId) return;
        off();
        resolve(ev.approvalId);
      });
    });
    await manager.sendTurn({ sessionId, prompt: "[APPROVAL] write", awaitCompletion: false });
    return { sessionId, approvalId: await asked };
  };
  const first = await ask();
  const second = await ask();
  manager.decideApproval({
    approvalId: first.approvalId,
    decision: "deny",
    requestId: `approval/${second.approvalId}/revoke`,
  });

  const revoke = () => manager.revokePendingApprovals({ sessionId: second.sessionId }, "Client disconnected");
  assert.deepEqual(revoke(), [second.approvalId]);
  assert.deepEqual(revoke(), [], "an approval is revoked once");
  await close();

  const reopened = new Project(root);
  try {
    assert.equal(reopened.approvals.get(first.approvalId)?.decision, "deny");
    assert.equal(reopened.approvals.get(second.approvalId)?.decision, "revoked");
    const events = reopened.events.filter(e => e.type === "ApprovalResolved");
    assert.equal(events.length, 2);
  } finally {
    reopened.close();
  }
});
