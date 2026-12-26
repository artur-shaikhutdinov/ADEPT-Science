// @story US-105, US-107, US-113, US-120, US-140
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
import { DEFAULT_PERMISSION_MODE, PROTOCOL_VERSION, type HarnessProfile } from "../packages/contracts/src/index.ts";
import { BUILTIN_HARNESS_PROFILES, probeHarnessProfile } from "../packages/harness/src/index.ts";
import {
  MOCK_ACP_SCRIPT,
  MOCK_CODEX_SCRIPT,
  runHarnessConformance,
} from "../packages/harness-conformance/src/index.ts";
import { HostClient, HostServer } from "../apps/server/src/index.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = path.join(repoRoot, "src", "cli.ts");

function gitSha(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v03-accept-"));
  const hostDir = path.join(tmp, "host");
  const proj1 = path.join(tmp, "proj1");
  const proj2 = path.join(tmp, "proj2");
  fs.mkdirSync(proj1, { recursive: true });
  fs.mkdirSync(proj2, { recursive: true });

  // 1. Run full conformance suites for both ACP and Codex app-server transports.
  const acpConformance = await runHarnessConformance({
    id: "acp:v03-accept",
    name: "V-03 Acceptance ACP",
    transport: "acp",
    builtin: false,
    executable: process.execPath,
    arguments: [MOCK_ACP_SCRIPT],
    envRefs: [],
    tier: "experimental",
  });
  assert.equal(acpConformance.passed, true, "ACP conformance suite must pass");

  const codexBase = BUILTIN_HARNESS_PROFILES.find(p => p.id === "codex")!;
  const codexConformance = await runHarnessConformance({
    ...codexBase,
    executable: process.execPath,
    arguments: [MOCK_CODEX_SCRIPT],
  });
  assert.equal(codexConformance.passed, true, "Codex conformance suite must pass");

  // 2. Boot single user-level HostServer and exercise multi-project IPC + WS v1 + CLI commands.
  const server = new HostServer(hostDir);
  await server.listen();

  let wsClient: HostClient | null = null;
  const protocolChecks: { name: string; passed: boolean }[] = [];
  try {
    const conn = await HostClient.connect({ hostDir, transport: "ws", clientKind: "v03-acceptance" });
    wsClient = conn.client;
    assert.equal(conn.hello.protocolVersion, PROTOCOL_VERSION);
    protocolChecks.push({ name: "ws-hello-v1", passed: true });

    const p1 = await wsClient.request("host.projects.open", { root: proj1 });
    const p2 = await wsClient.request("host.projects.open", { root: proj2 });
    assert.notEqual(p1.projectId, p2.projectId);
    protocolChecks.push({ name: "multi-project-open", passed: true });

    const catalog = await wsClient.request("harness.catalog.list");
    assert.equal(catalog.profiles.length, 10);
    protocolChecks.push({ name: "builtin-catalog-10", passed: true });

    // Exercise CLI subcommands against the running host daemon via ADEPT_HOME.
    const cliEnv = { ...process.env, ADEPT_HOME: tmp };
    const runCli = async (args: string[]) => {
      const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args], {
        env: cliEnv,
        encoding: "utf8",
      });
      return stdout;
    };

    const hostInfoRaw = await runCli(["host-info"]);
    const hostInfo = JSON.parse(hostInfoRaw);
    assert.equal(hostInfo.projects.length, 2);
    protocolChecks.push({ name: "cli-host-info", passed: true });

    const listRaw = await runCli(["harness-list"]);
    const listJson = JSON.parse(listRaw);
    assert.equal(listJson.profiles.length, 10);
    protocolChecks.push({ name: "cli-harness-list", passed: true });

    // Register a custom ACP profile via CLI and verify persistence.
    await runCli([
      "harness-register",
      JSON.stringify({
        id: "acp:cli-custom",
        name: "CLI Custom ACP",
        executable: process.execPath,
        arguments: [MOCK_ACP_SCRIPT],
      }),
    ]);
    const afterReg = await wsClient.request("harness.catalog.list");
    assert.equal(afterReg.profiles.length, 11);
    protocolChecks.push({ name: "cli-harness-register-custom-acp", passed: true });

    // Run a turn via CLI against the registered custom ACP profile.
    const turnOut = await runCli([
      "harness-turn",
      proj1,
      JSON.stringify({
        profileId: "acp:cli-custom",
        prompt: "V-03 acceptance ping",
        allowUnverifiedAuth: true,
      }),
    ]);
    const turnJson = JSON.parse(turnOut);
    assert.equal(turnJson.outcome, "completed");
    assert.ok(String(turnJson.text).includes("CONFORMANCE_OK"));
    protocolChecks.push({ name: "cli-harness-turn-streamed", passed: true });

    // Read scrubbed wire log via CLI.
    const wireOut = await runCli(["harness-wire", proj1, turnJson.sessionId]);
    const wireJson = JSON.parse(wireOut);
    assert.ok(wireJson.records.length > 0);
    assert.ok(!wireOut.includes("sk-mocksecret1234567890"));
    protocolChecks.push({ name: "cli-harness-wire-scrubbed", passed: true });
  } finally {
    wsClient?.close();
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }

  // 3. Probe built-in catalog on this runner (honestly separating conformancePassed vs liveVerified).
  const catalogMatrix = BUILTIN_HARNESS_PROFILES.map((profile: HarnessProfile) => {
    const probe = probeHarnessProfile(profile, { checkVersion: false });
    const conformancePassed =
      profile.transport === "codex-app-server" ? codexConformance.passed : acpConformance.passed;
    return {
      id: profile.id,
      name: profile.name,
      transport: profile.transport,
      defaultPermissionMode: DEFAULT_PERMISSION_MODE,
      cliStatus: probe.cliStatus,
      bridgeStatus: probe.bridgeStatus,
      authStatus: probe.authStatus,
      conformancePassed,
      liveVerified: false,
    };
  });

  const matrix = {
    schema: "adept.v03.harness-matrix.v1",
    commit: gitSha(),
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    protocolVersion: PROTOCOL_VERSION,
    protocolChecks,
    conformanceSuites: [acpConformance, codexConformance],
    catalog: catalogMatrix,
  };

  const outDir = path.join(repoRoot, "release");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, "v03-harness-matrix.json");
  fs.writeFileSync(outPath, JSON.stringify(matrix, null, 2) + "\n");
  console.log(
    `V-03 acceptance passed (${protocolChecks.length} protocol checks, 2 conformance suites, 10 built-in harnesses).`,
  );
  console.log(`Matrix written to ${outPath}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
