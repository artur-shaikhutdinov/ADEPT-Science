import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHost, HostClient } from "../apps/server/src/index.ts";
import {
  discoverHarnessModels,
  isModelNotFoundError,
  ModelHealthStore,
  readCodexConfiguredDefault,
} from "../packages/harness/src/index.ts";
import { LAYER_PRIORITY, LayerStackManager } from "../apps/web/src/hooks/useLayerStack.ts";
import { formatProjectDisplayName } from "../apps/web/src/lib/projectDisplay.ts";

test("PR-B1.1 P1-1: Codex modelNotFound when model is in models_cache.json (priority 1) + ModelHealthStore never mutates config.toml", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-b1-1-health-"));
  try {
    const codexDir = path.join(tmp, ".codex");
    const binDir = path.join(tmp, "bin");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    // Create deterministic fake codex executable so probeHarnessProfile succeeds on 3-OS CI
    const fakeSh = path.join(binDir, "codex");
    fs.writeFileSync(fakeSh, "#!/bin/sh\nexit 0\n", "utf8");
    try {
      fs.chmodSync(fakeSh, 0o755);
    } catch {}
    fs.writeFileSync(path.join(binDir, "codex.cmd"), "@echo off\r\nexit /b 0\r\n", "utf8");

    const configPath = path.join(codexDir, "config.toml");
    const originalConfig = 'model = "gpt-6.3-astra"\napproval_policy = "on-request"\n';
    fs.writeFileSync(configPath, originalConfig, "utf8");
    fs.writeFileSync(
      path.join(codexDir, "models_cache.json"),
      JSON.stringify(
        {
          models: [
            { slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", priority: 1, visibility: "list" },
            { slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol", priority: 2, visibility: "list" },
            { slug: "gpt-6-sol", display_name: "GPT-6-Sol", priority: 8, visibility: "list" },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    assert.equal(readCodexConfiguredDefault(tmp), "gpt-6.3-astra");

    const store = new ModelHealthStore(path.join(tmp, "model-health.json"));
    const accountKey = "chatgpt:plus";
    const codexProfile = {
      id: "codex",
      name: "Codex",
      builtin: true,
      transport: "codex-app-server" as const,
      executable: "codex",
      arguments: ["app-server"],
      envRefs: [] as string[],
      tier: "tier-1" as const,
    };
    const probeEnv = {
      homeDir: tmp,
      env: {
        ...process.env,
        PATH: binDir,
        ...(process.platform === "win32" ? { PATHEXT: ".CMD;.EXE" } : {}),
      },
    };

    // Before runtime failure, configured default is gpt-6.3-astra (even though it's in models_cache.json).
    const before = await discoverHarnessModels(codexProfile, probeEnv, tmp, store.getSnapshot("codex", accountKey));
    assert.equal(before.configuredDefaultModel, "gpt-6.3-astra");
    assert.equal(before.resolvedDefaultModel, "gpt-6.3-astra");

    // Simulate runtime modelNotFound from Codex app-server.
    const errMsg = "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.";
    assert.equal(isModelNotFoundError("modelNotFound", errMsg), true);
    assert.equal(isModelNotFoundError("rateLimitExceeded", "Quota exceeded"), false);
    assert.equal(isModelNotFoundError(undefined, "ECONNRESET network error"), false);

    store.recordUnavailable("codex", accountKey, "gpt-6.3-astra", errMsg);
    const afterFail = await discoverHarnessModels(codexProfile, probeEnv, tmp, store.getSnapshot("codex", accountKey));
    assert.ok(afterFail.defaultModelWarning?.includes("gpt-6.3-astra"));
    assert.ok(afterFail.unavailableModels?.some(u => u.id === "gpt-6.3-astra"));

    // User manually switches to gpt-6-sol and it succeeds -> becomes preferred verified Default.
    store.recordSuccess("codex", accountKey, "gpt-6-sol");
    const afterVerify = await discoverHarnessModels(
      codexProfile,
      probeEnv,
      tmp,
      store.getSnapshot("codex", accountKey),
    );
    assert.equal(afterVerify.resolvedDefaultModel, "gpt-6-sol");
    assert.ok(afterVerify.verifiedModels?.includes("gpt-6-sol"));

    // User's ~/.codex/config.toml must NEVER be modified!
    assert.equal(fs.readFileSync(configPath, "utf8"), originalConfig);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PR-B1.1 P0-1: host.sample.open isolates even if user project is named adept-oscillator-sample & is idempotent", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-b1-1-sample-"));
  const hostDir = path.join(tmp, "host");
  const userProjectDir = path.join(tmp, "adept-oscillator-sample");
  fs.mkdirSync(userProjectDir, { recursive: true });
  await ensureHost(hostDir);
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  try {
    const userProj = await client.request<{ projectId: string }>("host.projects.open", {
      root: userProjectDir,
    });

    // Unconditional Host guard: project.demo without options MUST reject a user project lacking .adept/sample-project.json
    await assert.rejects(
      () => client.request("project.demo", {}, { projectId: userProj.projectId }),
      /non-sample research project/i,
    );

    // Opening the oscillator sample must create host-managed <hostDir>/samples/oscillator
    const sample = await client.request<{ projectId: string; root: string }>("host.sample.open", {
      sampleId: "oscillator",
    });
    assert.notEqual(sample.projectId, userProj.projectId);
    assert.ok(fs.existsSync(path.join(sample.root, ".adept", "sample-project.json")));

    // User's own project must remain completely untouched (0 attempts, 0 events)
    const userSummary = await client.request<any>("project.inspect", {}, { projectId: userProj.projectId });
    assert.equal(userSummary.attempts.length, 0);
    assert.equal(userSummary.sequence, 0);

    // Accept R2 in sample project, then re-run host.sample.open -> idempotent, preserves accepted=R2 and 3 attempts
    const sampleSum1 = await client.request<any>("project.inspect", {}, { projectId: sample.projectId });
    assert.equal(sampleSum1.attempts.length, 4);
    await client.request(
      "review.submit",
      {
        projectId: sample.projectId,
        bindingId: sampleSum1.bindingId,
        candidate: "R2",
        decision: "Accepted",
        requestId: "b1-1-accept-r2",
        expectedAccepted: sampleSum1.accepted,
        expectedTarget: sampleSum1.target,
      },
      { projectId: sample.projectId },
    );

    const sampleAgain = await client.request<{ projectId: string }>("host.sample.open", {
      sampleId: "oscillator",
    });
    assert.equal(sampleAgain.projectId, sample.projectId);
    const sampleSum2 = await client.request<any>("project.inspect", {}, { projectId: sample.projectId });
    assert.equal(sampleSum2.accepted, "R2");
    assert.equal(sampleSum2.attempts.length, 4);
  } finally {
    try {
      await client.request("host.shutdown");
    } catch {}
    client.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  }
});

test("PR-B1.1 P0-2: Cross-project Needs You uses globally unique IDs and disambiguates identical project basenames", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-b1-1-inbox-"));
  const hostDir = path.join(tmp, "host");
  const projADir = path.join(tmp, "labA", "research");
  const projBDir = path.join(tmp, "labB", "research");
  fs.mkdirSync(path.join(projADir, ".adept"), { recursive: true });
  fs.mkdirSync(path.join(projBDir, ".adept"), { recursive: true });
  const testMarker = JSON.stringify({ schema: 1, kind: "oscillator", testFixture: true }, null, 2);
  fs.writeFileSync(path.join(projADir, ".adept", "sample-project.json"), testMarker, "utf8");
  fs.writeFileSync(path.join(projBDir, ".adept", "sample-project.json"), testMarker, "utf8");

  // Verify basename disambiguation helper
  const summaryList = [
    { projectId: "pA", root: projADir, sequence: 1, pendingInboxCount: 2 },
    { projectId: "pB", root: projBDir, sequence: 1, pendingInboxCount: 2 },
  ];
  assert.equal(formatProjectDisplayName(projADir, summaryList), "labA/research");
  assert.equal(formatProjectDisplayName(projBDir, summaryList), "labB/research");

  await ensureHost(hostDir);
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  try {
    const pA = await client.request<{ projectId: string }>("host.projects.open", { root: projADir });
    const pB = await client.request<{ projectId: string }>("host.projects.open", { root: projBDir });
    await client.request("project.demo", {}, { projectId: pA.projectId });
    await client.request("project.demo", {}, { projectId: pB.projectId });

    const inboxBefore = await client.request<{ items: Array<{ id: string; projectId: string }> }>("host.inbox.list");
    assert.equal(inboxBefore.items.length, 4);
    const uniqueIds = new Set(inboxBefore.items.map(i => i.id));
    assert.equal(uniqueIds.size, 4, "Every Needs You item across projects must have a globally unique ID");

    // Resolve unit-error and R2 in project A
    const sumA = await client.request<any>("project.inspect", {}, { projectId: pA.projectId });
    await client.request(
      "review.submit",
      {
        projectId: pA.projectId,
        bindingId: sumA.bindingId,
        candidate: "unit-error",
        decision: "Rejected",
        reason: "unit error",
        requestId: "b1-1-rej-ue-a",
        expectedAccepted: sumA.accepted,
        expectedTarget: sumA.target,
      },
      { projectId: pA.projectId },
    );
    await client.request(
      "review.submit",
      {
        projectId: pA.projectId,
        bindingId: sumA.bindingId,
        candidate: "R2",
        decision: "Accepted",
        requestId: "b1-1-acc-r2-a",
        expectedAccepted: sumA.accepted,
        expectedTarget: sumA.target,
      },
      { projectId: pA.projectId },
    );

    // FUN-02 (#79): a rejection without a reason is refused at ingress over IPC and WebSocket alike.
    const sumB = await client.request<any>("project.inspect", {}, { projectId: pB.projectId });
    const ws = (await HostClient.connect({ hostDir, transport: "ws", clientKind: "test" })).client;
    try {
      for (const [via, c] of [
        ["ipc", client],
        ["ws", ws],
      ] as const) {
        for (const reason of [undefined, "  "]) {
          await assert.rejects(
            () =>
              c.request(
                "review.submit",
                {
                  projectId: pB.projectId,
                  bindingId: sumB.bindingId,
                  candidate: "unit-error",
                  decision: "Rejected",
                  requestId: `b1-1-noreason-${via}`,
                  expectedAccepted: sumB.accepted,
                  expectedTarget: sumB.target,
                  ...(reason === undefined ? {} : { reason }),
                },
                { projectId: pB.projectId },
              ),
            (err: any) => err.failure?.code === "INVALID_REQUEST",
            `${via} must refuse a rejection without a reason`,
          );
        }
      }
    } finally {
      ws.close();
    }
    const sumBAfter = await client.request<any>("project.inspect", {}, { projectId: pB.projectId });
    assert.equal(sumBAfter.sequence, sumB.sequence, "a refused rejection appends nothing");

    const inboxAfter = await client.request<{ items: Array<{ id: string; projectId: string }> }>("host.inbox.list");
    assert.equal(inboxAfter.items.length, 2);
    assert.ok(inboxAfter.items.every(i => i.projectId === pB.projectId));
  } finally {
    try {
      await client.request("host.shutdown");
    } catch {}
    client.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  }
});

test("PR-B1.1 P1-4: LayerStack closes OVERLAY_DRAWER before OVERLAY_PANE on Escape", () => {
  const mgr = new LayerStackManager();
  const closed: string[] = [];
  mgr.push({
    id: "overlay-right-rail",
    priority: LAYER_PRIORITY.OVERLAY_PANE,
    onEscape: () => {
      closed.push("overlay-right-rail");
      mgr.remove("overlay-right-rail", false);
    },
  });
  mgr.push({
    id: "bottom-drawer",
    priority: LAYER_PRIORITY.OVERLAY_DRAWER,
    onEscape: () => {
      closed.push("bottom-drawer");
      mgr.remove("bottom-drawer", false);
    },
  });
  assert.equal(mgr.handleEscape(), true);
  assert.deepEqual(closed, ["bottom-drawer"]);
  assert.equal(mgr.handleEscape(), true);
  assert.deepEqual(closed, ["bottom-drawer", "overlay-right-rail"]);
});
