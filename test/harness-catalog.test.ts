import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_PERMISSION_MODE,
  validatePermissionMode,
  type HarnessProfile,
} from "../packages/contracts/src/index.ts";
import {
  BUILTIN_HARNESS_PROFILES,
  ProfileStore,
  discoverHarnessModels,
  probeHarnessProfile,
} from "../packages/harness/src/index.ts";

const EXPECTED_BUILTIN_IDS = [
  "claude-code",
  "codex",
  "opencode",
  "cursor",
  "antigravity",
  "kimi",
  "minimax",
  "zcode",
  "deepseek",
  "qoder",
];

function createStubExecutable(dir: string, name: string): string {
  const filename = process.platform === "win32" ? `${name}.cmd` : name;
  const full = path.join(dir, filename);
  const content =
    process.platform === "win32"
      ? "@echo off\r\necho stub 1.2.3\r\n"
      : "#!/bin/sh\necho stub 1.2.3\n";
  fs.writeFileSync(full, content, { mode: 0o755 });
  return full;
}

test("FR-AGT-03 built-in catalog ships all 10 harnesses with safe supervised default", () => {
  assert.equal(DEFAULT_PERMISSION_MODE, "supervised");
  assert.equal(validatePermissionMode(undefined), "supervised");
  assert.equal(BUILTIN_HARNESS_PROFILES.length, 10);
  const ids = BUILTIN_HARNESS_PROFILES.map(p => p.id);
  for (const expected of EXPECTED_BUILTIN_IDS) {
    assert.ok(ids.includes(expected), `Missing built-in harness profile: ${expected}`);
  }
  for (const profile of BUILTIN_HARNESS_PROFILES) {
    assert.equal(profile.builtin, true);
    assert.ok(profile.executable.length > 0);
    assert.ok(Array.isArray(profile.arguments));
    assert.ok(Array.isArray(profile.envRefs));
  }
});

test("ProfileStore registers, persists, reloads, and removes custom ACP profiles with strict validation", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-profiles-"));
  try {
    const store = new ProfileStore(tmp);
    assert.equal(store.list().length, 10);

    const custom: HarnessProfile = {
      id: "acp:lab-custom",
      name: "Lab Custom ACP",
      transport: "acp",
      builtin: false,
      executable: process.execPath,
      arguments: ["--version"],
      envRefs: ["LAB_TOKEN"],
      tier: "experimental",
    };
    const saved = store.register(custom);
    assert.equal(saved.id, "acp:lab-custom");
    assert.equal(saved.builtin, false);

    // Reload from disk in a fresh ProfileStore instance.
    const reloaded = new ProfileStore(tmp);
    assert.equal(reloaded.list().length, 11);
    assert.equal(reloaded.get("acp:lab-custom")?.name, "Lab Custom ACP");

    // Reject invalid profile IDs and overwriting built-in IDs.
    assert.throws(
      () => store.register({ ...custom, id: "bad-id-without-prefix" }),
      (e: any) => e.failure?.code === "INVALID_REQUEST",
    );
    assert.throws(
      () => store.register({ ...custom, id: "codex" }),
      (e: any) => e.failure?.code === "INVALID_REQUEST",
    );
    assert.throws(
      () => store.register({ ...custom, id: "acp:nul-exec", executable: "bad\0bin" }),
      (e: any) => e.failure?.code === "INVALID_REQUEST",
    );
    assert.throws(
      () => store.remove("codex"),
      (e: any) => e.failure?.code === "INVALID_REQUEST",
    );

    assert.equal(reloaded.remove("acp:lab-custom"), true);
    assert.equal(reloaded.get("acp:lab-custom"), undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test("probeHarnessProfile separately diagnoses missing CLI, missing ACP bridge, and missing auth", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-probe-"));
  const fakeHome = path.join(tmp, "home");
  const fakeBin = path.join(tmp, "bin");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });

  try {
    const emptyEnv = {
      env: { PATH: fakeBin, Path: fakeBin },
      homeDir: fakeHome,
      cwd: tmp,
      checkVersion: false,
    };

    // 1. Missing CLI completely -> cliStatus: missing, bridgeStatus: missing.
    const zcode = BUILTIN_HARNESS_PROFILES.find(p => p.id === "zcode")!;
    const missing = probeHarnessProfile(zcode, emptyEnv);
    assert.equal(missing.cliStatus, "missing");
    assert.equal(missing.bridgeStatus, "missing");
    assert.equal(missing.ready, false);

    // 2. Native CLI (`zcode`) present, ACP bridge (`zcode-acp-server`) missing -> clearly separated!
    createStubExecutable(fakeBin, "zcode");
    const missingBridge = probeHarnessProfile(zcode, emptyEnv);
    assert.equal(missingBridge.cliStatus, "found");
    assert.equal(missingBridge.bridgeStatus, "missing");
    assert.equal(missingBridge.ready, false);
    assert.match(missingBridge.degradedControls.map(d => d.reason).join(" "), /bridge/i);

    // 3. Bridge installed, but no auth file/env -> cli found, bridge found, auth needs-login!
    createStubExecutable(fakeBin, "zcode-acp-server");
    const needsAuth = probeHarnessProfile(zcode, { ...emptyEnv, checkVersion: true });
    assert.equal(needsAuth.cliStatus, "found");
    assert.equal(needsAuth.bridgeStatus, "found");
    assert.equal(needsAuth.authStatus, "needs-login");
    assert.equal(needsAuth.ready, false);
    assert.match(needsAuth.bridgeVersion ?? "", /stub 1\.2\.3/);

    // 4. Auth file present -> authStatus ready and overall ready: true.
    fs.mkdirSync(path.join(fakeHome, ".zcode"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".zcode", "auth.json"), "{}");
    const authed = probeHarnessProfile(zcode, emptyEnv);
    assert.equal(authed.authStatus, "ready");
    assert.equal(authed.ready, true);

    // 5. Fallback transport (claude-code): native `claude` present without `claude-agent-acp`
    //    falls back to `stream-json` while reporting bridgeStatus: missing.
    const claude = BUILTIN_HARNESS_PROFILES.find(p => p.id === "claude-code")!;
    createStubExecutable(fakeBin, "claude");
    fs.writeFileSync(path.join(fakeHome, ".claude.json"), "{}");
    const claudeFallback = probeHarnessProfile(claude, emptyEnv);
    assert.equal(claudeFallback.cliStatus, "found");
    assert.equal(claudeFallback.bridgeStatus, "missing");
    assert.equal(claudeFallback.effectiveTransport, "stream-json");
    assert.equal(claudeFallback.ready, true);
    assert.equal(claudeFallback.capabilities.approvals, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test("discoverHarnessModels reads live Codex models_cache.json and reports not_installed honestly", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-models-"));
  const fakeHome = path.join(tmp, "home");
  const fakeBin = path.join(tmp, "bin");
  fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  try {
    const codex = BUILTIN_HARNESS_PROFILES.find(p => p.id === "codex")!;
    createStubExecutable(fakeBin, "codex");
    fs.writeFileSync(
      path.join(fakeHome, ".codex", "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-6.2-astra",
            display_name: "GPT-6.2-Astra",
            description: "Reasoning flagship",
            default_reasoning_level: "medium",
            supported_reasoning_levels: [
              { effort: "low" },
              { effort: "medium" },
              { effort: "high" },
              { effort: "xhigh" },
              { effort: "max" },
            ],
            additional_speed_tiers: ["fast"],
          },
          {
            slug: "hidden-internal",
            display_name: "Hidden",
            visibility: "hide",
          },
        ],
      }),
    );

    const res = await discoverHarnessModels(
      codex,
      { env: { PATH: fakeBin, Path: fakeBin }, homeDir: fakeHome, cwd: tmp },
      tmp,
    );
    assert.equal(res.status, "cache");
    assert.equal(res.models.length, 2);
    assert.equal(res.models[0].isDefault, true);
    assert.equal(res.models[1].id, "gpt-6.2-astra");
    assert.equal(res.models[1].label, "GPT-6.2-Astra");
    assert.deepEqual(res.models[1].reasoningEfforts, ["low", "medium", "high", "xhigh", "max"]);
    assert.equal(res.models[1].supportsFast, true);

    // Missing executable for a custom ACP harness returns not_installed with only the Default entry (no fabricated models).
    const missingProfile: HarnessProfile = {
      id: "acp:missing-cli",
      name: "Missing CLI",
      transport: "acp",
      builtin: false,
      executable: "definitely-not-installed-adept-xyz",
      arguments: [],
      envRefs: [],
      tier: "experimental",
    };
    const missingRes = await discoverHarnessModels(
      missingProfile,
      { env: { PATH: fakeBin, Path: fakeBin }, homeDir: fakeHome, cwd: tmp },
      tmp,
    );
    assert.equal(missingRes.status, "not_installed");
    assert.equal(missingRes.models.length, 1);
    assert.equal(missingRes.models[0].isDefault, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
