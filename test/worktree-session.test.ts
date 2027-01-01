import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";

test("one thread has independent supervised sessions in two experiments and the primary checkout", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "worktree-session-"));
  const hostDir = path.join(base, "host"),
    root = path.join(base, "repo");
  fs.mkdirSync(root);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      windowsHide: true,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(base, "empty.gitconfig") },
    });
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "base");
  const server = new HostServer(hostDir);
  await server.listen();
  t.after(async () => {
    await server.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 15 });
  });
  const { client } = await HostClient.connect({ hostDir, transport: "ws", clientKind: "test" });
  t.after(() => client.close());
  const { projectId } = await client.request("host.projects.open", { root });
  const meta = { projectId };
  await client.request("host.projects.trust.set", { projectId, trusted: true });
  const profileId = "acp:experiment-mock";
  await client.request("harness.profile.register", {
    profile: {
      id: profileId,
      name: "Experiment",
      transport: "acp",
      builtin: false,
      executable: process.execPath,
      arguments: [MOCK_ACP_SCRIPT],
      envRefs: [],
      tier: "experimental",
    },
  });
  const create = async () => {
    const { reviewDigest } = await client.request("worktree.preview", { includeNew: [], excludeTracked: [] }, meta);
    return client.request(
      "worktree.create",
      { requestId: randomUUID(), reviewDigest, includeNew: [], excludeTracked: [] },
      meta,
    );
  };
  const a = await create(),
    b = await create();
  const start = (worktreeId?: string) =>
    client.request(
      "harness.session.start",
      { profileId, worktreeId, threadId: "experiment", allowUnverifiedAuth: true },
      meta,
    );
  const ids = new Set<string>();
  for (const worktreeId of [a.worktreeId, b.worktreeId, undefined]) {
    const { sessionId, permissionMode } = await start(worktreeId);
    assert.equal(permissionMode, "supervised");
    ids.add(sessionId);
    assert.equal((await start(worktreeId)).sessionId, sessionId);
    const { text } = await client.request("harness.turn.send", { sessionId, prompt: "[CHECK_CWD]" }, meta);
    assert.equal(
      fs.realpathSync.native(text!.trim()),
      fs.realpathSync.native(worktreeId ? path.join(hostDir, "worktrees", worktreeId) : root),
    );
  }
  assert.equal(ids.size, 3);
  const remove = () =>
    client.request(
      "worktree.remove",
      { worktreeId: a.worktreeId, snapshot: a.snapshot, requestId: randomUUID() },
      meta,
    );
  await assert.rejects(remove(), /Close the worktree session/);
  const { sessionId } = await start(a.worktreeId);
  await assert.rejects(
    client.request("harness.turn.send", { sessionId, threadId: "another", prompt: "other" }, meta),
    /Thread does not own/,
  );
  await client.request("harness.session.close", { sessionId }, meta);
  await remove();
  await assert.rejects(start(a.worktreeId), /not ready/);
});
