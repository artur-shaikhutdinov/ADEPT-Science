// @story US-121, US-125, US-127
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  defaultHostConfig,
  ServiceError,
  type HarnessProfile,
  type HostConfig,
  type KeychainStatus,
} from "../packages/contracts/src/index.ts";
import {
  buildHarnessEnv,
  checkCredentialGrant,
  computeExecutableDigest,
  InMemoryKeychainBackend,
  OsKeychainStore,
  probeHarnessProfile,
  StreamingSecretScrubber,
  type KeychainBackend,
} from "../packages/harness/src/index.ts";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";

const execFileAsync = promisify(execFile);

class UnavailableKeychainBackend implements KeychainBackend {
  probe() {
    return {
      available: false,
      backend: "none" as const,
      reason: "Simulated headless environment without OS Keychain",
    };
  }
  get(): string | null {
    return null;
  }
  set(): void {
    throw new ServiceError("KEYCHAIN_UNAVAILABLE", "OS Keychain unavailable");
  }
  delete(): boolean {
    return false;
  }
  listRefs(): string[] {
    return [];
  }
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("V-06.2: StreamingSecretScrubber scrubs secrets >= 4 chars even when split across chunks", () => {
  const secret = "sk-test-ALPHA987654321";
  const shortSecret = "s3cr";
  const scrubber = new StreamingSecretScrubber([secret, shortSecret]);
  // Split secret across 3 delta chunks
  const c1 = scrubber.push("Response token is sk-test-");
  const c2 = scrubber.push("ALPHA987");
  const c3 = scrubber.push("654321 and short s3");
  const c4 = scrubber.push("cr done.");
  const tail = scrubber.flush();
  const combined = c1 + c2 + c3 + c4 + tail;
  assert.ok(!combined.includes(secret), "Full secret must not appear in combined stream");
  assert.ok(!combined.includes(shortSecret), "4-char secret must not appear in combined stream");
  assert.ok(combined.includes("[REDACTED]"), "Redacted marker must appear");
  assert.ok(combined.includes("done."), "Non-secret trailing text must be preserved");
});

test("V-06.2: Per-harness minimal env isolation & Custom ACP executableDigest credential grant", () => {
  const tmp = makeTempDir("adept-v062-env-");
  try {
    const fakeBin = path.join(tmp, "custom-acp.js");
    fs.writeFileSync(fakeBin, "console.log('v1');\n", "utf8");
    const digestV1 = computeExecutableDigest(fakeBin);
    assert.ok(digestV1, "Executable digest must be computed");

    const keychain = new InMemoryKeychainBackend();
    keychain.set("OPENAI_API_KEY", "sk-openai-secret-111111");
    keychain.set("ANTHROPIC_API_KEY", "sk-anthropic-secret-222222");
    keychain.set("CUSTOM_ACP_TOKEN", "tok-custom-secret-333333");

    const sourceEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: os.homedir(),
      OPENAI_API_KEY: "env-openai-fallback",
      ANTHROPIC_API_KEY: "env-anthropic-fallback",
      UNRELATED_AWS_SECRET: "aws-should-never-leak",
    };

    const codexProfile: HarnessProfile = {
      id: "codex",
      name: "Codex",
      builtin: true,
      tier: "tier-1",
      transport: "codex-app-server",
      executable: "codex",
      arguments: [],
      envRefs: ["OPENAI_API_KEY"],
    };

    const { env: codexEnv, secretValues } = buildHarnessEnv(
      codexProfile,
      fakeBin,
      sourceEnv,
      keychain,
      defaultHostConfig(),
    );
    // Keychain takes priority over env var
    assert.equal(codexEnv.OPENAI_API_KEY, "sk-openai-secret-111111");
    // Other harness secrets & unrelated env secrets must NOT be injected
    assert.equal(codexEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(codexEnv.CUSTOM_ACP_TOKEN, undefined);
    assert.equal(codexEnv.UNRELATED_AWS_SECRET, undefined);
    assert.ok(secretValues.includes("sk-openai-secret-111111"));

    // Custom ACP without explicit grant must be rejected with APPROVAL_REQUIRED
    const customProfile: HarnessProfile = {
      id: "acp:my-lab",
      name: "My Lab ACP",
      builtin: false,
      tier: "experimental",
      transport: "acp",
      executable: fakeBin,
      arguments: [],
      envRefs: ["CUSTOM_ACP_TOKEN"],
    };
    const cfgNoGrant = defaultHostConfig();
    assert.throws(
      () => buildHarnessEnv(customProfile, fakeBin, sourceEnv, keychain, cfgNoGrant),
      (err: any) => err?.failure?.code === "APPROVAL_REQUIRED",
    );

    // With explicit grant matching executableDigest -> allowed
    const cfgGranted: HostConfig = {
      ...defaultHostConfig(),
      profileCredentialGrants: {
        "acp:my-lab": {
          envRefs: ["CUSTOM_ACP_TOKEN"],
          executableDigest: digestV1,
          argumentsDigest: checkCredentialGrant(customProfile, digestV1, cfgNoGrant).argumentsDigest,
          grantedAt: new Date().toISOString(),
        },
      },
    };
    const { env: customEnv } = buildHarnessEnv(customProfile, fakeBin, sourceEnv, keychain, cfgGranted);
    assert.equal(customEnv.CUSTOM_ACP_TOKEN, "tok-custom-secret-333333");
    assert.equal(customEnv.OPENAI_API_KEY, undefined);

    // Mutate executable -> digest changes -> re-approval required!
    fs.writeFileSync(fakeBin, "console.log('v2-tampered');\n", "utf8");
    assert.throws(
      () => buildHarnessEnv(customProfile, fakeBin, sourceEnv, keychain, cfgGranted),
      (err: any) => err?.failure?.details?.grantProblem === "executable",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("V-06.2: Auth source priority (OS Keychain > Env > Vendor CLI)", () => {
  const tmp = makeTempDir("adept-v062-auth-");
  try {
    const profile: HarnessProfile = {
      id: "codex",
      name: "Codex",
      builtin: true,
      tier: "tier-1",
      transport: "codex-app-server",
      executable: "codex",
      arguments: [],
      envRefs: ["OPENAI_API_KEY"],
    };

    const pKeychain = probeHarnessProfile(profile, {
      homeDir: tmp,
      env: { OPENAI_API_KEY: "env-val" },
      keychainRefs: new Set(["OPENAI_API_KEY"]),
      checkVersion: false,
    });
    assert.equal(pKeychain.activeSource, "keychain");
    assert.equal(pKeychain.authStatus, "ready");

    const pEnv = probeHarnessProfile(profile, {
      homeDir: tmp,
      env: { OPENAI_API_KEY: "env-val" },
      keychainRefs: new Set(),
      checkVersion: false,
    });
    assert.equal(pEnv.activeSource, "env");
    assert.equal(pEnv.authStatus, "ready");

    fs.mkdirSync(path.join(tmp, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".codex", "auth.json"), "{}", "utf8");
    const pVendor = probeHarnessProfile(profile, {
      homeDir: tmp,
      env: {},
      keychainRefs: new Set(),
      checkVersion: false,
    });
    assert.equal(pVendor.activeSource, "vendor-cli");
    assert.equal(pVendor.authStatus, "ready");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("V-06.2: HostServer RPC security boundary (WS UNAUTHORIZED vs IPC), config concurrency, migration, ceiling revocation & conformance", async () => {
  const tmp = makeTempDir("adept-v062-host-");
  const hostDir = path.join(tmp, "host");
  const projDir = path.join(tmp, "project");
  fs.mkdirSync(projDir, { recursive: true });

  const keychain = new InMemoryKeychainBackend();
  const server = new HostServer(
    hostDir,
    { env: { ...process.env, KIMI_API_KEY: "env-kimi-fallback-val" } },
    { keychain },
  );
  const info = await server.listen();

  const { client: ipc } = await HostClient.connect({
    hostDir,
    transport: "ipc",
    ipcEndpointOverride: info.ipcEndpoint,
    tokenOverride: server.token,
  });
  const { client: ws } = await HostClient.connect({
    hostDir,
    transport: "ws",
    wsUrlOverride: info.wsUrl,
    tokenOverride: server.token,
  });

  try {
    // 1. Default policy is strictly supervised ceiling & supervised default
    const cfg0 = await ws.request<HostConfig>("host.config.get");
    assert.equal(cfg0.defaultPermissionMode, "supervised");
    assert.equal(cfg0.maxPermissionCeiling, "supervised");
    assert.equal(cfg0.requirePlanGateForMutating, true);
    assert.equal(cfg0.allowFallbackToVerifiedModel, false);

    // 2. WebSocket CANNOT write or delete secrets, raise maxPermissionCeiling, or grant profile credentials
    await assert.rejects(
      ws.request("keychain.setLocal", { envRef: "OPENAI_API_KEY", value: "sk-ws-blocked" }),
      (e: any) => e?.failure?.code === "UNAUTHORIZED",
    );
    await assert.rejects(
      ws.request("keychain.deleteLocal", { envRef: "OPENAI_API_KEY" }),
      (e: any) => e?.failure?.code === "UNAUTHORIZED",
    );
    await assert.rejects(
      ws.request("host.config.update", { patch: { maxPermissionCeiling: "auto" } }),
      (e: any) => e?.failure?.code === "UNAUTHORIZED",
    );
    await assert.rejects(
      // The types do not offer a grant from before the arguments counted, nor "full" as the default.
      ws.request<unknown>("host.config.update", {
        patch: {
          profileCredentialGrants: {
            "acp:test": { envRefs: ["OPENAI_API_KEY"], executableDigest: null, grantedAt: new Date().toISOString() },
          },
        },
      }),
      (e: any) => e?.failure?.code === "UNAUTHORIZED",
    );

    // 3. Setting defaultPermissionMode = "full" is forbidden even over trusted IPC
    await assert.rejects(
      ipc.request<unknown>("host.config.update", { patch: { defaultPermissionMode: "full" } }),
      (e: any) => e?.failure?.code === "INVALID_REQUEST",
    );

    // 4. Subscribe to host.config.changed over WS and verify broadcast + optimistic concurrency CONFIG_CONFLICT
    const broadcasts: HostConfig[] = [];
    ws.onAnyEvent(ev => {
      if (ev.topic === "host.config.changed") broadcasts.push(ev.payload as HostConfig);
    });
    await ws.request("host.config.subscribe");

    const migrated1 = await ws.request<{ migrated: boolean; config: HostConfig }>("host.config.migrateLocalStorage", {
      reviewerHarness: "antigravity",
      reviewerModelPin: "gemini-2.5-pro",
    });
    assert.equal(migrated1.migrated, true);
    assert.equal(migrated1.config.reviewerHarness, "antigravity");
    assert.equal(migrated1.config.reviewerModelPin, "gemini-2.5-pro");

    // Second migration is idempotent no-op
    const migrated2 = await ws.request<{ migrated: boolean; config: HostConfig }>("host.config.migrateLocalStorage", {
      reviewerHarness: "claude-code",
    });
    assert.equal(migrated2.migrated, false);
    assert.equal(migrated2.config.reviewerHarness, "antigravity");

    // Stale expectedRevision -> CONFIG_CONFLICT
    await assert.rejects(
      ws.request("host.config.update", {
        patch: { reviewerHarness: "codex" },
        expectedRevision: 0,
      }),
      (e: any) => e?.failure?.code === "CONFIG_CONFLICT",
    );

    // 5. IPC secret write -> activeSource becomes keychain, zero secret values in keychain.status
    const setRes = await ipc.request<{ saved: boolean; status: KeychainStatus }>("keychain.setLocal", {
      envRef: "KIMI_API_KEY",
      value: "sk-kimi-secret-999999",
    });
    assert.equal(setRes.saved, true);
    const statusJson = JSON.stringify(setRes.status);
    assert.ok(!statusJson.includes("sk-kimi-secret-999999"), "keychain.status must never leak secret values");
    const kimiRef = setRes.status.refs.find(r => r.envRef === "KIMI_API_KEY");
    assert.equal(kimiRef?.inKeychain, true);
    assert.equal(kimiRef?.activeSource, "keychain");

    // 6. Run conformance -> persists conformancePassed independently of liveVerified;
    // then delete KIMI_API_KEY -> marks kimi diagnostic stale + returns fallbackWarning because env var exists!
    const conf = await ipc.request<any>("harness.conformance.run", { profileId: "kimi" });
    assert.equal(conf.report.passed, true);
    assert.equal(conf.diagnostic.conformancePassed, true);
    assert.equal(conf.diagnostic.liveVerified, undefined);

    const delRes = await ipc.request<{ deleted: boolean; fallbackWarning: string | null }>("keychain.deleteLocal", {
      envRef: "KIMI_API_KEY",
    });
    assert.equal(delRes.deleted, true);
    assert.ok(delRes.fallbackWarning && delRes.fallbackWarning.includes("KIMI_API_KEY"));

    const diagAfter = await ipc.request<{ diagnostics: Record<string, any> }>("harness.diagnostics.list");
    assert.equal(diagAfter.diagnostics.kimi.stale, true);

    // 7. Permission ceiling enforcement & active session downgrade
    await ipc.request("harness.profile.register", {
      profile: {
        id: "acp:mock-v062",
        name: "Mock V062 ACP",
        builtin: false,
        tier: "experimental",
        transport: "acp",
        executable: process.execPath,
        arguments: [MOCK_ACP_SCRIPT],
        envRefs: [],
      },
    });
    const opened = await ipc.request<{ projectId: string }>("host.projects.open", { root: projDir });

    // Under default supervised ceiling, starting an "auto" session is rejected with SANDBOX_DENIED
    await assert.rejects(
      ipc.request(
        "harness.session.start",
        { profileId: "acp:mock-v062", permissionMode: "auto", allowUnverifiedAuth: true },
        { projectId: opened.projectId },
      ),
      (e: any) => e?.failure?.code === "SANDBOX_DENIED",
    );

    // Raise ceiling via trusted IPC to "auto", start session in "auto", then lower ceiling back to "supervised"
    const raised = await ipc.request<HostConfig>("host.config.update", {
      patch: { maxPermissionCeiling: "auto" },
    });
    assert.equal(raised.maxPermissionCeiling, "auto");

    const sess = await ipc.request<{ sessionId: string; permissionMode: string }>(
      "harness.session.start",
      { profileId: "acp:mock-v062", permissionMode: "auto", allowUnverifiedAuth: true },
      { projectId: opened.projectId },
    );
    assert.equal(sess.permissionMode, "auto");

    const lowered = await ipc.request<HostConfig>("host.config.update", {
      patch: { maxPermissionCeiling: "supervised" },
    });
    assert.equal(lowered.maxPermissionCeiling, "supervised");
    assert.equal(lowered.defaultPermissionMode, "supervised");

    // Verify WS received host.config.changed broadcasts
    assert.ok(broadcasts.length >= 2, "Expected WS client to receive host.config.changed broadcasts");

    // 8. CLI commands against running host (async execFile!)
    const cliEntry = path.resolve("src/cli.ts");
    const envWithHost = { ...process.env, ADEPT_HOST_DIR: hostDir };
    const { stdout: cfgOut } = await execFileAsync(process.execPath, [cliEntry, "config", "get"], { env: envWithHost });
    const cliCfg = JSON.parse(cfgOut);
    assert.equal(cliCfg.reviewerHarness, "antigravity");

    const { stdout: statusOut } = await execFileAsync(process.execPath, [cliEntry, "secret", "status"], {
      env: envWithHost,
    });
    assert.equal(JSON.parse(statusOut).available, true);
  } finally {
    ws.close();
    ipc.close();
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  }
});

test("a secret entered in place of an envRef name is never repeated", async t => {
  const tmp = makeTempDir("adept-envref-echo-");
  const hostDir = path.join(tmp, "host");
  const server = new HostServer(hostDir, {}, { keychain: new InMemoryKeychainBackend() });
  await server.listen();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc" });
  t.after(async () => {
    client.close();
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });

  const secret = "sk-pasted-0123456789";
  const grant = { envRefs: [secret], executableDigest: null, grantedAt: new Date().toISOString() };
  const requests: [method: string, params: Record<string, unknown>][] = [
    ["keychain.setLocal", { envRef: secret, value: "x" }],
    ["keychain.deleteLocal", { envRef: secret }],
    ["host.config.update", { patch: { profileCredentialGrants: { "acp:test": grant } } }],
  ];
  for (const [method, params] of requests) {
    await assert.rejects(client.request(method, params), (err: ServiceError) => {
      assert.equal(err.failure.code, "INVALID_REQUEST", method);
      assert.ok(!(JSON.stringify(err.failure) + err.stack).includes(secret), `${method} repeats the input`);
      return true;
    });
  }

  // The input of the CLI stays open here: `set` must refuse the name before it asks for the value.
  for (const sub of ["set", "delete"]) {
    const run = execFileAsync(process.execPath, [path.resolve("src/cli.ts"), "secret", sub, secret], {
      env: { ...process.env, ADEPT_HOST_DIR: hostDir },
      timeout: 30_000,
    });
    const { stdout, stderr } = await run.then(
      () => assert.fail(`secret ${sub} accepted the name`),
      (err: { stdout: string; stderr: string }) => err,
    );
    assert.ok(!(stdout + stderr).includes(secret), `secret ${sub} prints the input`);
    assert.equal(JSON.parse(stderr).code, "INVALID_REQUEST", sub);
  }
});

test("V-06.2: Unavailable OS Keychain fails closed with KEYCHAIN_UNAVAILABLE and zero plaintext files", async () => {
  const tmp = makeTempDir("adept-v062-no-kc-");
  const hostDir = path.join(tmp, "host");
  const server = new HostServer(hostDir, {}, { keychain: new UnavailableKeychainBackend() });
  const info = await server.listen();
  const { client: ipc } = await HostClient.connect({
    hostDir,
    transport: "ipc",
    ipcEndpointOverride: info.ipcEndpoint,
    tokenOverride: server.token,
  });
  try {
    const st = await ipc.request<KeychainStatus>("keychain.status");
    assert.equal(st.available, false);
    await assert.rejects(
      ipc.request("keychain.setLocal", { envRef: "OPENAI_API_KEY", value: "sk-must-not-write-plaintext" }),
      (e: any) => e?.failure?.code === "KEYCHAIN_UNAVAILABLE",
    );
    // Ensure secret value never appears anywhere in hostDir
    const walk = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) files.push(...walk(full));
        else files.push(full);
      }
      return files;
    };
    for (const f of walk(hostDir)) {
      if (f.endsWith(".sqlite")) continue;
      const content = fs.readFileSync(f, "utf8");
      assert.ok(!content.includes("sk-must-not-write-plaintext"), `Plaintext secret leaked to ${f}`);
    }
  } finally {
    ipc.close();
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  }
});

test("V-06.2: Native OS Keychain round-trip (and Windows clean-room Cyrillic+spaces path)", async () => {
  const tmp = makeTempDir("adept-v062-native-kc-");
  const testRef = `ADEPT_TEST_V062_${process.pid}_${Date.now()}`;
  const testVal = `secret-roundtrip-${Date.now()}-XYZ`;

  try {
    if (process.platform === "win32") {
      // Copy compiled adept-win-keychain.exe to a clean-room folder with Cyrillic + spaces outside repo
      const builtExe = path.resolve("dist", "adept-win-keychain.exe");
      assert.ok(fs.existsSync(builtExe), "dist/adept-win-keychain.exe must exist after pnpm build");
      const cleanDir = path.join(tmp, "Тест Пробел Keychain");
      fs.mkdirSync(cleanDir, { recursive: true });
      const cleanExe = path.join(cleanDir, "adept-win-keychain.exe");
      fs.copyFileSync(builtExe, cleanExe);

      const prevHelperEnv = process.env.ADEPT_WIN_KEYCHAIN;
      process.env.ADEPT_WIN_KEYCHAIN = cleanExe;
      const store = new OsKeychainStore(cleanDir);
      const probe = store.probe();
      assert.equal(probe.available, true, `Windows Credential Manager must be available: ${probe.reason}`);
      assert.equal(probe.backend, "windows-credman");
      try {
        store.set(testRef, testVal);
        assert.equal(store.get(testRef), testVal);
        assert.ok(store.listRefs().includes(testRef));
        assert.equal(store.delete(testRef), true);
        assert.equal(store.get(testRef), null);
      } finally {
        try {
          store.delete(testRef);
        } catch {}
        if (prevHelperEnv === undefined) delete process.env.ADEPT_WIN_KEYCHAIN;
        else process.env.ADEPT_WIN_KEYCHAIN = prevHelperEnv;
      }
    } else {
      const store = new OsKeychainStore(tmp);
      const probe = store.probe();
      if (probe.available) {
        try {
          store.set(testRef, testVal);
          assert.equal(store.get(testRef), testVal);
          assert.ok(store.listRefs().includes(testRef));
          assert.equal(store.delete(testRef), true);
          assert.equal(store.get(testRef), null);
        } finally {
          try {
            store.delete(testRef);
          } catch {}
        }
      } else {
        // Headless Linux without unlocked keyring must honestly report unavailable
        assert.equal(probe.available, false);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("V-06.2.1: ACP model discovery timeout vs live, unified isolated env, catalog preservation & live-session harvesting", async () => {
  const tmp = makeTempDir("adept-v0621-disc-");
  const hostDir = path.join(tmp, "host");
  const projDir = path.join(tmp, "proj");
  fs.mkdirSync(projDir, { recursive: true });

  // Deterministic slow mock ACP script that emits availableModels + currentModelId + contextWindow
  const slowAcpScript = path.join(tmp, "slow-acp.mjs");
  fs.writeFileSync(
    slowAcpScript,
    `
import { createInterface } from "node:readline";
const delayMs = Number(process.env.MOCK_HARNESS_DELAY_MS || "0");
const rl = createInterface({ input: process.stdin });
const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
rl.on("line", line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "slow-acp", version: "1.0" } } });
  } else if (msg.method === "session/new") {
    setTimeout(() => {
      send({
        id: msg.id,
        result: {
          sessionId: "sess-slow-1",
          models: {
            currentModelId: "vendor/M3.1-Flash",
            availableModels: [
              { modelId: "vendor/M4", name: "M4", contextWindow: 400000 },
              { modelId: "vendor/M3.1-Flash", name: "M3.1-Flash", contextWindow: 400000 },
              { modelId: "vendor/M3", name: "M3", contextWindow: 512000 },
            ],
          },
          configOptions: [
            {
              id: "thought_level",
              category: "thought_level",
              options: [{ value: "low" }, { value: "medium" }, { value: "high" }],
            },
          ],
        },
      });
    }, delayMs);
  }
});
`,
    "utf8",
  );

  const keychain = new InMemoryKeychainBackend();
  const server = new HostServer(hostDir, { env: { ...process.env, MOCK_HARNESS_DELAY_MS: "500" } }, { keychain });
  const info = await server.listen();
  const { client: ipc } = await HostClient.connect({
    hostDir,
    transport: "ipc",
    ipcEndpointOverride: info.ipcEndpoint,
    tokenOverride: server.token,
  });

  try {
    await ipc.request("harness.profile.register", {
      profile: {
        id: "acp:slow-models",
        name: "Slow Models ACP",
        builtin: false,
        tier: "experimental",
        transport: "acp",
        executable: process.execPath,
        arguments: [slowAcpScript],
        envRefs: [],
      },
    });

    // 1. Short timeout (< 500ms delay) -> status: "timeout" with explicit message
    const timedOut = await ipc.request<any>("harness.models.list", {
      profileId: "acp:slow-models",
      refresh: true,
      timeoutMs: 250,
    });
    assert.equal(timedOut.status, "timeout");
    assert.ok(String(timedOut.message || "").includes("Timed out"));

    // 2. Sufficient timeout -> status: "live" with all models, friendly Default label, contextWindow & efforts
    const live = await ipc.request<any>("harness.models.list", {
      profileId: "acp:slow-models",
      refresh: true,
      timeoutMs: 5000,
    });
    assert.equal(live.status, "live");
    assert.equal(live.configuredDefaultModel, "vendor/M3.1-Flash");
    assert.equal(live.models[0].label, "Slow Models ACP Default (M3.1-Flash)");
    assert.equal(live.models.find((m: any) => m.id === "vendor/M3")?.contextWindow, 512000);
    assert.deepEqual(live.models.find((m: any) => m.id === "vendor/M4")?.reasoningEfforts, ["low", "medium", "high"]);

    // 3. Subsequent refresh timeout preserves last known good catalog while surfacing timeout warning
    const preserved = await ipc.request<any>("harness.models.list", {
      profileId: "acp:slow-models",
      refresh: true,
      timeoutMs: 250,
    });
    assert.equal(preserved.status, "timeout");
    assert.ok(
      preserved.models.some((m: any) => m.id === "vendor/M4"),
      "Previous live models must be preserved on refresh timeout",
    );

    // 4. Live ACP session harvests availableModels directly into HostServer model cache
    await ipc.request("harness.profile.register", {
      profile: {
        id: "acp:harvest-models",
        name: "Harvest ACP",
        builtin: false,
        tier: "experimental",
        transport: "acp",
        executable: process.execPath,
        arguments: [slowAcpScript],
        envRefs: [],
      },
    });
    const opened = await ipc.request<{ projectId: string }>("host.projects.open", { root: projDir });
    await ipc.request(
      "harness.session.start",
      { profileId: "acp:harvest-models", permissionMode: "supervised", allowUnverifiedAuth: true },
      { projectId: opened.projectId },
    );
    const allCached = await ipc.request<{ byProfile: Record<string, any> }>("harness.models.list", {});
    assert.equal(allCached.byProfile["acp:harvest-models"]?.status, "live");
    assert.ok(
      allCached.byProfile["acp:harvest-models"]?.models?.some((m: any) => m.id === "vendor/M3.1-Flash"),
      "Live ACP session must harvest availableModels into model cache",
    );
  } finally {
    ipc.close();
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  }
});

test("V-06.2.1: Packaged clean-room host-daemon runs harness.conformance.run outside repo (Cyrillic+spaces path)", async () => {
  const tmp = makeTempDir("adept-v0621-pkg-");
  const cleanDir = path.join(tmp, "Тест Пробел Packaged");
  const hostDir = path.join(tmp, "host");
  fs.mkdirSync(cleanDir, { recursive: true });
  fs.mkdirSync(hostDir, { recursive: true });

  const daemonSrc = path.resolve("dist", "host-daemon.mjs");
  const acpSrc = path.resolve("dist", "mock-acp-agent.mjs");
  const codexSrc = path.resolve("dist", "mock-codex-agent.mjs");
  assert.ok(fs.existsSync(daemonSrc), "dist/host-daemon.mjs must exist");
  assert.ok(fs.existsSync(acpSrc), "dist/mock-acp-agent.mjs must exist");
  assert.ok(fs.existsSync(codexSrc), "dist/mock-codex-agent.mjs must exist");

  const cleanDist = path.join(cleanDir, "dist");
  const cleanPy = path.join(cleanDir, "packages", "science", "python");
  fs.mkdirSync(cleanDist, { recursive: true });
  fs.mkdirSync(cleanPy, { recursive: true });

  fs.copyFileSync(daemonSrc, path.join(cleanDist, "host-daemon.mjs"));
  fs.copyFileSync(acpSrc, path.join(cleanDist, "mock-acp-agent.mjs"));
  fs.copyFileSync(codexSrc, path.join(cleanDist, "mock-codex-agent.mjs"));
  const distNodeModules = path.resolve("dist", "node_modules");
  if (fs.existsSync(distNodeModules)) {
    fs.cpSync(distNodeModules, path.join(cleanDist, "node_modules"), { recursive: true });
  }
  fs.cpSync(path.resolve("packages", "science", "python"), cleanPy, { recursive: true });

  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [path.join(cleanDist, "host-daemon.mjs"), hostDir], {
    cwd: cleanDir,
    env: { ...process.env, ADEPT_HOST_DIR: hostDir },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  try {
    // Wait for session.key + ws.json
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (fs.existsSync(path.join(hostDir, "ws.json")) && fs.existsSync(path.join(hostDir, "session.key"))) {
        break;
      }
      await new Promise(r => setTimeout(r, 80));
    }
    const { client } = await HostClient.connect({ hostDir, transport: "ipc" });
    try {
      const acpRes = await client.request<any>("harness.conformance.run", { profileId: "minimax" });
      assert.equal(acpRes.report.passed, true, "Packaged ACP conformance must pass outside repo");
      const codexRes = await client.request<any>("harness.conformance.run", { profileId: "codex" });
      assert.equal(codexRes.report.passed, true, "Packaged Codex conformance must pass outside repo");
    } finally {
      await client.request("host.shutdown").catch(() => {});
      client.close();
    }
  } finally {
    try {
      child.kill();
    } catch {}
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 80 });
  }
});

test("V-06.2.1: requirePlanGateForMutating enforcement (true vs false) & independent lastLiveTurn tracking", async () => {
  const tmp = makeTempDir("adept-v0621-plangate-");
  const hostDir = path.join(tmp, "host");
  const projDir = path.join(tmp, "proj");
  fs.mkdirSync(projDir, { recursive: true });

  const keychain = new InMemoryKeychainBackend();
  const server = new HostServer(hostDir, {}, { keychain });
  const info = await server.listen();
  const { client: ipc } = await HostClient.connect({
    hostDir,
    transport: "ipc",
    ipcEndpointOverride: info.ipcEndpoint,
    tokenOverride: server.token,
  });

  try {
    await ipc.request("harness.profile.register", {
      profile: {
        id: "acp:mock-pg",
        name: "Mock PlanGate ACP",
        builtin: false,
        tier: "experimental",
        transport: "acp",
        executable: process.execPath,
        arguments: [MOCK_ACP_SCRIPT],
        envRefs: [],
      },
    });
    const opened = await ipc.request<{ projectId: string }>("host.projects.open", { root: projDir });

    // Raise ceiling to "full" via trusted IPC so we can test Plan Gate blocking auto-approval in "full" mode!
    await ipc.request("host.config.update", {
      patch: { maxPermissionCeiling: "full", requirePlanGateForMutating: true },
    });

    const sess1 = await ipc.request<{ sessionId: string }>(
      "harness.session.start",
      { profileId: "acp:mock-pg", permissionMode: "full", allowUnverifiedAuth: true },
      { projectId: opened.projectId },
    );

    // 1. With requirePlanGateForMutating=true: mutating turn forces Plan Gate -> emits proposedPlan!
    const tPlan = await ipc.request<any>(
      "harness.turn.send",
      { sessionId: sess1.sessionId, prompt: "Edit solver.py", mutating: true, awaitCompletion: true },
      { projectId: opened.projectId },
    );
    assert.ok(tPlan.proposedPlan, "mutating turn without approved plan must trigger Plan Gate");

    // 2. Also verify lastLiveTurnAt & lastLiveTurnModel recorded independently of liveVerified
    const diags = await ipc.request<{ diagnostics: Record<string, any> }>("harness.diagnostics.list", {});
    assert.ok(diags.diagnostics["acp:mock-pg"]?.lastLiveTurnAt, "lastLiveTurnAt must be recorded on completed turn");
    assert.equal(
      diags.diagnostics["acp:mock-pg"]?.liveVerified,
      undefined,
      "liveVerified must remain separate from regular turns",
    );

    // 3. With requirePlanGateForMutating=true and NO approved plan, [APPROVAL] mutating tool is NOT auto-approved even in "full" mode
    await ipc.request("harness.events.subscribe", {}, { projectId: opened.projectId });
    let planGateApprovalSeen = false;
    ipc.onAnyEvent(ev => {
      if (ev.topic === "harness.event" && (ev.payload as any)?.type === "approval.requested") {
        const p = ev.payload as any;
        if (String(p.summary || "").includes("[Plan Gate]")) {
          planGateApprovalSeen = true;
          void ipc.request(
            "harness.approval.decide",
            { approvalId: p.approvalId, decision: "allow-once" },
            { projectId: opened.projectId },
          );
        }
      }
    });
    const tApprovalBlocked = await ipc.request<any>(
      "harness.turn.send",
      { sessionId: sess1.sessionId, prompt: "[APPROVAL] edit file", awaitCompletion: true },
      { projectId: opened.projectId },
    );
    assert.equal(tApprovalBlocked.outcome, "completed");
    assert.equal(
      planGateApprovalSeen,
      true,
      "Plan Gate must block auto-approval on mutating tools when requirePlanGateForMutating=true",
    );

    // 4. Switch requirePlanGateForMutating=false -> mutating turn does NOT force Plan Gate
    await ipc.request("host.config.update", {
      patch: { requirePlanGateForMutating: false },
    });
    const sess2 = await ipc.request<{ sessionId: string }>(
      "harness.session.start",
      { profileId: "acp:mock-pg", permissionMode: "full", allowUnverifiedAuth: true },
      { projectId: opened.projectId },
    );
    const tDirect = await ipc.request<any>(
      "harness.turn.send",
      { sessionId: sess2.sessionId, prompt: "Edit solver.py directly", mutating: true, awaitCompletion: true },
      { projectId: opened.projectId },
    );
    assert.equal(tDirect.proposedPlan, undefined, "requirePlanGateForMutating=false must not force Plan Gate");
  } finally {
    ipc.close();
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  }
});
