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
  return { root, project, manager, start, close };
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
