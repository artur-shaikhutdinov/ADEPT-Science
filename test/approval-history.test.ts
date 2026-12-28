// @story US-120, US-122
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import type { PermissionMode } from "../packages/contracts/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";

// UX-02 (#58): the chat shows a thread's approvals from the journal; Needs You carries the thread of each approval.
test("harness.approval.list: thread, request time, decision, actor and time of each approval", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-approval-history-"));
  const hostDir = path.join(base, "host");
  const projectDir = path.join(base, "proj");
  fs.mkdirSync(projectDir, { recursive: true });
  const server = new HostServer(hostDir);
  await server.listen();
  t.after(async () => {
    await server.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  });
  const { client } = await HostClient.connect({ hostDir, transport: "ws", clientKind: "test" });
  t.after(() => client.close());
  const { projectId } = await client.request("host.projects.open", { root: projectDir });
  await client.request("harness.profile.register", {
    profile: {
      id: "acp:approval-mock",
      name: "Approval Mock ACP",
      transport: "acp",
      builtin: false,
      executable: process.execPath,
      arguments: [MOCK_ACP_SCRIPT],
      envRefs: [],
      tier: "experimental",
    },
  });
  const { sessionId } = await client.request(
    "harness.session.start",
    { profileId: "acp:approval-mock", permissionMode: "supervised", allowUnverifiedAuth: true },
    { projectId },
  );
  const sub = await client.request("harness.events.subscribe", { sessionId }, { projectId });
  let requested: { approvalId: string; turnId: string } | null = null;
  client.onStream(sub.streamId, ev => {
    const p = ev.payload as { type?: string; approvalId?: string; turnId?: string };
    if (p?.type === "approval.requested" && p.approvalId && p.turnId) {
      requested = { approvalId: p.approvalId, turnId: p.turnId };
    }
  });

  const turn = client.request(
    "harness.turn.send",
    { sessionId, threadId: "thread-a", prompt: "[APPROVAL] write the artifact", awaitCompletion: true },
    { projectId },
  );
  for (let i = 0; i < 200 && !requested; i++) await pause(25);
  assert.ok(requested, "approval.requested event");
  const { approvalId, turnId } = requested as { approvalId: string; turnId: string };

  // Needs You and the chat see the same host approval, with its thread.
  const inbox = await client.request("host.inbox.list");
  const item = inbox.items.find((i: { kind: string; payload: { approvalId?: string } }) => {
    return i.kind === "approval" && i.payload.approvalId === approvalId;
  });
  assert.ok(item, "approval in Needs You");
  assert.equal(item.payload.threadId, "thread-a");
  assert.equal(item.payload.turnId, turnId);
  assert.equal(item.targetThreadId, "thread-a");

  const pending = await client.request("harness.approval.list", { threadId: "thread-a" }, { projectId });
  assert.equal(pending.approvals.length, 1);
  const [p] = pending.approvals;
  assert.equal(p.approvalId, approvalId);
  assert.equal(p.turnId, turnId);
  assert.equal(p.sessionId, sessionId);
  assert.equal(p.threadId, "thread-a");
  assert.equal(p.permissionMode, "supervised");
  assert.equal(p.decision, undefined);
  assert.ok(Number.isFinite(Date.parse(p.requestedAt!)), "requestedAt");

  const other = await client.request("harness.approval.list", { threadId: "thread-b" }, { projectId });
  assert.deepEqual(other.approvals, []);

  // Deny: the agent receives the refusal, and the record keeps who decided and when.
  await client.request("harness.approval.decide", { approvalId, decision: "deny" }, { projectId });
  const done = await turn;
  assert.match(String(done.text), /DENIED_BY_CLIENT/);

  const decided = await client.request("harness.approval.list", { threadId: "thread-a" }, { projectId });
  assert.equal(decided.approvals.length, 1);
  const [d] = decided.approvals;
  assert.equal(d.decision, "deny");
  assert.equal(d.decidedBy, os.userInfo().username);
  assert.ok(Date.parse(d.decidedAt!) >= Date.parse(d.requestedAt!), "decidedAt after requestedAt");
  const after = await client.request("host.inbox.list");
  assert.ok(!after.items.some((i: { kind: string }) => i.kind === "approval"), "Needs You is empty");

  const all = await client.request("harness.approval.list", {}, { projectId });
  assert.equal(all.approvals.length, 1);
  const bySession = await client.request("harness.approval.list", { sessionId: "unknown" }, { projectId });
  assert.deepEqual(bySession.approvals, []);
});

test("a request that the host answers by itself is never listed as waiting", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-approval-auto-"));
  const hostDir = path.join(base, "host");
  const server = new HostServer(hostDir);
  await server.listen();
  t.after(async () => {
    await server.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  });
  // Only a local client may raise the ceiling.
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  t.after(() => client.close());
  await client.request("host.config.update", {
    patch: { maxPermissionCeiling: "full", requirePlanGateForMutating: false },
  });
  await client.request("harness.profile.register", {
    profile: {
      id: "acp:approval-mock",
      name: "Approval Mock ACP",
      transport: "acp",
      builtin: false,
      executable: process.execPath,
      arguments: [MOCK_ACP_SCRIPT],
      envRefs: [],
      tier: "experimental",
    },
  });
  const root = path.join(base, "proj");
  fs.mkdirSync(root);
  const { projectId } = await client.request("host.projects.open", { root });
  const start = async (permissionMode: PermissionMode) => {
    const profile = { profileId: "acp:approval-mock", permissionMode, allowUnverifiedAuth: true };
    return (await client.request("harness.session.start", profile, { projectId })).sessionId as string;
  };
  const send = (sessionId: string) =>
    client.request("harness.turn.send", { sessionId, prompt: "[APPROVAL]", awaitCompletion: true }, { projectId });
  const lists: string[][] = [];
  const sub = await client.request("host.inbox.subscribe");
  client.onStream(sub.streamId, ev => {
    const { items } = ev.payload as { items: Array<{ payload: { approvalId: string } }> };
    lists.push(items.map(i => i.payload.approvalId));
  });

  await send(await start("full"));
  const [answered] = (await client.request("harness.approval.list", {}, { projectId })).approvals;
  assert.equal(answered.automatic, "full");
  assert.ok(lists.length > 0, "the clients are told");
  assert.deepEqual(lists.flat(), []);

  // One that waits for the user is listed at once, as before.
  const turn = send(await start("supervised"));
  for (let i = 0; i < 200 && !lists.at(-1)?.length; i++) await pause(25);
  const [approvalId] = lists.at(-1)!;
  assert.ok(approvalId, "listed while it waits");
  await client.request("harness.approval.decide", { approvalId, decision: "allow-once" }, { projectId });
  await turn;
  assert.deepEqual(lists.at(-1), []);
  const decided = (await client.request("harness.approval.list", {}, { projectId })).approvals.at(-1)!;
  assert.deepEqual([decided.approvalId, decided.decision, decided.automatic], [approvalId, "allow-once", undefined]);
});
