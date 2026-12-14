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
      (err: any) => err?.failure?.code === "APPROVAL_REQUIRED",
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
      ws.request("host.config.update", {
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
      ipc.request("host.config.update", { patch: { defaultPermissionMode: "full" } }),
      (e: any) => e?.failure?.code === "INVALID_REQUEST",
    );

    // 4. Subscribe to host.config.changed over WS and verify broadcast + optimistic concurrency CONFIG_CONFLICT
    const broadcasts: HostConfig[] = [];
    ws.onAnyEvent(ev => {
      if (ev.topic === "host.config.changed") broadcasts.push(ev.payload as HostConfig);
    });
    await ws.request("host.config.subscribe");

    const migrated1 = await ws.request<{ migrated: boolean; config: HostConfig }>(
      "host.config.migrateLocalStorage",
      { reviewerHarness: "antigravity", reviewerModelPin: "gemini-2.5-pro" },
    );
    assert.equal(migrated1.migrated, true);
    assert.equal(migrated1.config.reviewerHarness, "antigravity");
    assert.equal(migrated1.config.reviewerModelPin, "gemini-2.5-pro");

    // Second migration is idempotent no-op
    const migrated2 = await ws.request<{ migrated: boolean; config: HostConfig }>(
      "host.config.migrateLocalStorage",
      { reviewerHarness: "claude-code" },
    );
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
    const { stdout: cfgOut } = await execFileAsync(
      process.execPath,
      [cliEntry, "config", "get"],
      { env: envWithHost },
    );
    const cliCfg = JSON.parse(cfgOut);
    assert.equal(cliCfg.reviewerHarness, "antigravity");

    const { stdout: statusOut } = await execFileAsync(
      process.execPath,
      [cliEntry, "secret", "status"],
      { env: envWithHost },
    );
    assert.equal(JSON.parse(statusOut).available, true);
  } finally {
    ws.close();
    ipc.close();
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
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
