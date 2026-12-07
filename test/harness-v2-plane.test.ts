import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { MOCK_ACP_SCRIPT, MOCK_CODEX_SCRIPT } from "../packages/harness-conformance/src/index.ts";

test("V-05.1 PR-D: MCP auto-inject, PLAYBOOK, plan_gate, queue/steer/stop_unconfirmed, Codex items/diff/resume & ThreadLease", async t => {
  if (!fs.existsSync(path.resolve("dist/science-mcp.mjs"))) {
    execFileSync(process.execPath, [path.resolve("scripts/build.mjs")], { stdio: "inherit", windowsHide: true });
  }

  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v051-prd-"));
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
  const opened = await client.request("host.projects.open", { root: projectDir });
  const pid = opened.projectId;

  await client.request("harness.profile.register", {
    profile: {
      id: "acp:prd-mock",
      name: "PR-D Mock ACP",
      transport: "acp",
      builtin: false,
      executable: process.execPath,
      arguments: [MOCK_ACP_SCRIPT],
      envRefs: [],
      tier: "experimental",
    },
  });

  // 1. Auto-injected .adept/mcp.json + .adept/PLAYBOOK.md + non-empty mcpServers in ACP session/new
  const sess = await client.request(
    "harness.session.start",
    { profileId: "acp:prd-mock", permissionMode: "supervised", allowUnverifiedAuth: true },
    { projectId: pid },
  );
  assert.ok(fs.existsSync(path.join(projectDir, ".adept", "mcp.json")));
  assert.ok(fs.existsSync(path.join(projectDir, ".adept", "PLAYBOOK.md")));
  const mcpCheck = await client.request(
    "harness.turn.send",
    { sessionId: sess.sessionId, prompt: "[CHECK_MCP]" },
    { projectId: pid },
  );
  assert.match(mcpCheck.text, /MCP_COUNT=1:adept-science/);

  // 2. Server plan_gate (ProposedPlan + approve)
  const events: any[] = [];
  const evSub = await client.request("harness.events.subscribe", { sessionId: sess.sessionId }, { projectId: pid });
  client.onStream(evSub.streamId, ev => events.push(ev.payload));

  const planTurn = await client.request(
    "harness.turn.send",
    { sessionId: sess.sessionId, mode: "plan", prompt: "Plan oscillator verification" },
    { projectId: pid },
  );
  assert.ok(planTurn.proposedPlan?.planId);
  assert.equal(planTurn.proposedPlan.status, "pending");
  assert.ok(planTurn.proposedPlan.steps.length >= 2);
  assert.ok(events.some(e => e?.type === "plan.proposed"));

  const listedPlans = await client.request("harness.plan.list", { sessionId: sess.sessionId }, { projectId: pid });
  assert.equal(listedPlans.plans.length, 1);
  const approvedPlan = await client.request(
    "harness.plan.approve",
    { planId: planTurn.proposedPlan.planId, reason: "Looks solid" },
    { projectId: pid },
  );
  assert.equal(approvedPlan.status, "approved");

  // 3. FIFO turn queue while active + steer
  const slowStart = await client.request(
    "harness.turn.send",
    { sessionId: sess.sessionId, prompt: "[SLOW]", awaitCompletion: false },
    { projectId: pid },
  );
  assert.equal(slowStart.status, "running");
  const queued = await client.request(
    "harness.turn.queue",
    { sessionId: sess.sessionId, prompt: "Queued follow-up" },
    { projectId: pid },
  );
  assert.equal(queued.status, "queued");
  assert.equal(queued.position, 1);

  const steered = await client.request(
    "harness.turn.steer",
    { sessionId: sess.sessionId, prompt: "Steered immediately" },
    { projectId: pid },
  );
  assert.equal(steered.outcome, "completed");

  // Wait briefly for the FIFO queued turn to finish draining before testing stop_unconfirmed.
  for (let i = 0; i < 60; i++) {
    const list = await client.request("harness.session.list", {}, { projectId: pid });
    const s = list.sessions.find((x: any) => x.sessionId === sess.sessionId);
    if (!s?.activeTurnId) break;
    await pause(30);
  }

  // 4. Honest stop_unconfirmed when transport ignores cancel beyond timeoutMs
  await client.request(
    "harness.turn.send",
    { sessionId: sess.sessionId, prompt: "[STUBBORN_SLOW]", awaitCompletion: false },
    { projectId: pid },
  );
  const stopRes = await client.request(
    "harness.turn.interrupt",
    { sessionId: sess.sessionId, timeoutMs: 120 },
    { projectId: pid },
  );
  assert.equal(stopRes.outcome, "stop_unconfirmed");

  // 5. Multi-client ThreadLease: client2 lease preserves pending approval when client1 disconnects!
  const c1 = (await HostClient.connect({ hostDir, transport: "ws", clientKind: "web" })).client;
  const c2 = (await HostClient.connect({ hostDir, transport: "ws", clientKind: "web" })).client;
  t.after(() => {
    c1.close();
    c2.close();
  });
  const leaseSess = await c1.request(
    "harness.session.start",
    { profileId: "acp:prd-mock", permissionMode: "supervised", allowUnverifiedAuth: true },
    { projectId: pid },
  );
  await c2.request("harness.lease.acquire", { sessionId: leaseSess.sessionId }, { projectId: pid });

  let approvalId = "";
  const c2Sub = await c2.request("harness.events.subscribe", { sessionId: leaseSess.sessionId }, { projectId: pid });
  c2.onStream(c2Sub.streamId, ev => {
    if ((ev.payload as any)?.type === "approval.requested") {
      approvalId = String((ev.payload as any).approvalId || "");
    }
  });
  await c1.request(
    "harness.turn.send",
    { sessionId: leaseSess.sessionId, prompt: "[APPROVAL] lease test", awaitCompletion: false },
    { projectId: pid },
  );
  for (let i = 0; i < 100 && !approvalId; i++) await pause(30);
  assert.ok(approvalId, "Expected approval.requested event");

  // Disconnect c1 — because c2 holds a ThreadLease, approval MUST NOT be revoked!
  c1.close();
  await pause(120);
  const resolved = await c2.request(
    "harness.approval.decide",
    { approvalId, decision: "allow-once" },
    { projectId: pid },
  );
  assert.equal(resolved.decision, "allow-once");

  // 6. Codex thread/resume + item/* + turn/diff/updated
  const { CodexAppServerTransport } = await import("../packages/harness/src/transports/codex.ts");
  const codex = new CodexAppServerTransport(process.execPath, [MOCK_CODEX_SCRIPT], process.env);
  t.after(() => codex.close().catch(() => {}));
  const startedCodex = await codex.start(projectDir, null, "supervised", { resumeThreadId: "thread-prev-42" });
  assert.equal(startedCodex.remoteSessionId, "thread-prev-42");

  const codexEvents: any[] = [];
  const codexTurn = await codex.runTurn({
    sessionId: "codex-s1",
    turnId: "codex-t1",
    prompt: "[ITEMS_AND_DIFF]",
    model: null,
    permissionMode: "supervised",
    onEvent: e => codexEvents.push(e),
    onWire: () => {},
    requestApproval: async () => "deny",
  });
  await codex.close();
  assert.equal(codexTurn.outcome, "completed");
  assert.ok(codexEvents.some(e => e.type === "tool.call" && e.toolCallId === "item-cmd-1"));
  assert.ok(codexEvents.some(e => e.type === "tool.result" && e.toolCallId === "item-cmd-1"));
  assert.ok(codexEvents.some(e => e.type === "diff.updated" && String(e.diff).includes("+k = 9")));
});
