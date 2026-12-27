// Host-owned project trust (`<hostDir>/trust.json`) and sandboxed read-only git wiring (#53, Part 2B).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HostClient, HostServer, ProjectTrustStore } from "../apps/server/src/index.ts";
import {
  GIT_UNAVAILABLE,
  probeGitSandbox,
  resetGitDriverCache,
  type GitSandboxProbeResult,
} from "../packages/execution/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";

function mkBase(prefix = "adept-trust-"): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function rmBase(base: string) {
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 25, retryDelay: 60 });
}

function initGitRepo(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const run = (args: string[]) => {
    const res = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  };
  run(["init"]);
  run(["config", "user.name", "ADEPT Trust Test"]);
  run(["config", "user.email", "trust@adept.science"]);
  fs.writeFileSync(path.join(dir, "model.py"), "k = 4\n");
  run(["add", "model.py"]);
  run(["commit", "-m", "initial"]);
  fs.writeFileSync(path.join(dir, "model.py"), "k = 9\n");
}

function runCli(hostDir: string, args: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  const env = { ...process.env, ADEPT_HOST_DIR: hostDir };
  return new Promise(resolve => {
    execFile(process.execPath, [CLI, ...args], { env, timeout: 60_000, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ status: err ? 1 : 0, stdout, stderr }),
    );
  });
}

test("ProjectTrustStore: binds root+projectId strictly, persists atomically, and fails closed on corrupt/unreadable files", t => {
  const base = mkBase();
  t.after(() => rmBase(base));
  const hostDir = path.join(base, "host");
  fs.mkdirSync(hostDir, { recursive: true });
  const rootA = path.join(base, "proj-a");
  const rootB = path.join(base, "proj-b");

  const store = new ProjectTrustStore(hostDir, () => "2026-12-27T00:00:00.000Z");
  assert.equal(store.error, null);
  assert.equal(store.isTrusted(rootA, UUID_A), false);

  assert.equal(store.trust(rootA, UUID_A, "user", { strict: true }), true);
  assert.equal(store.isTrusted(rootA, UUID_A), true);
  // Different projectId at the same root does NOT inherit trust.
  assert.equal(store.isTrusted(rootA, UUID_B), false);
  // Same projectId at a different root does NOT inherit trust.
  assert.equal(store.isTrusted(rootB, UUID_A), false);

  // Persists across restart.
  const reloaded = new ProjectTrustStore(hostDir);
  assert.equal(reloaded.isTrusted(rootA, UUID_A), true);
  assert.equal(reloaded.isTrusted(rootA, UUID_B), false);

  assert.equal(reloaded.untrust(rootA, UUID_A, { strict: true }), true);
  assert.equal(new ProjectTrustStore(hostDir).isTrusted(rootA, UUID_A), false);

  // Corrupt trust.json is moved aside and fails closed (nothing trusted).
  fs.writeFileSync(path.join(hostDir, "trust.json"), "{not-valid-json");
  const afterCorrupt = new ProjectTrustStore(hostDir);
  assert.equal(afterCorrupt.isTrusted(rootA, UUID_A), false);
  assert.match(afterCorrupt.error ?? "", /invalid/i);
  assert.ok(fs.readdirSync(hostDir).some(name => name.startsWith("trust.json.invalid-")));

  // Unreadable trust.json (directory in place of file) enters read-only fail-closed mode.
  const badHostDir = path.join(base, "bad-host");
  fs.mkdirSync(path.join(badHostDir, "trust.json"), { recursive: true });
  const readOnlyStore = new ProjectTrustStore(badHostDir);
  assert.equal(readOnlyStore.isTrusted(rootA, UUID_A), false);
  assert.match(readOnlyStore.error ?? "", /could not be read/i);
  assert.throws(() => readOnlyStore.trust(rootA, UUID_A, "user", { strict: true }), /could not be read/i);
  assert.equal(readOnlyStore.isTrusted(rootA, UUID_A), false);
});

test("HostServer auto-trust policy: fresh/empty dirs & samples are trusted; foreign repos & pre-existing .adept dirs start untrusted", async t => {
  const base = mkBase();
  const hostDir = path.join(base, "host");
  const freshDir = path.join(base, "fresh-project");
  const emptyDir = path.join(base, "empty-project");
  const foreignGitDir = path.join(base, "foreign-git");
  const preExistingAdeptDir = path.join(base, "imported-project");
  const sampleDir = path.join(hostDir, "samples", "oscillator");

  fs.mkdirSync(emptyDir, { recursive: true });
  initGitRepo(foreignGitDir);
  const preProject = new Project(preExistingAdeptDir);
  preProject.close();
  fs.mkdirSync(sampleDir, { recursive: true });
  fs.writeFileSync(path.join(sampleDir, "seed.txt"), "sample file\n");

  const servers: HostServer[] = [];
  const clients: HostClient[] = [];
  t.after(async () => {
    for (const c of clients) c.close();
    for (const s of servers) await s.close();
    rmBase(base);
  });

  const server = new HostServer(hostDir);
  servers.push(server);
  await server.listen();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  clients.push(client);

  const openedFresh = await client.request("host.projects.open", { root: freshDir });
  assert.equal(openedFresh.trusted, true, "brand-new directory is auto-trusted");

  const openedEmpty = await client.request("host.projects.open", { root: emptyDir });
  assert.equal(openedEmpty.trusted, true, "empty local directory is auto-trusted");

  const openedSample = await client.request("host.projects.open", { root: sampleDir });
  assert.equal(openedSample.trusted, true, "built-in sample directory is auto-trusted");

  const openedForeign = await client.request("host.projects.open", { root: foreignGitDir });
  assert.equal(openedForeign.trusted, false, "pre-existing foreign git repo starts untrusted");

  const openedImported = await client.request("host.projects.open", { root: preExistingAdeptDir });
  assert.equal(openedImported.trusted, false, "pre-existing .adept project starts untrusted");

  const listed = await client.request("host.projects.list");
  const byId = new Map(listed.projects.map(p => [p.projectId, p.trusted]));
  assert.equal(byId.get(openedFresh.projectId), true);
  assert.equal(byId.get(openedEmpty.projectId), true);
  assert.equal(byId.get(openedSample.projectId), true);
  assert.equal(byId.get(openedForeign.projectId), false);
  assert.equal(byId.get(openedImported.projectId), false);

  // Explicit trust via RPC updates host.projects.list and persists across host restart.
  const trustedRes = await client.request("host.projects.trust.set", {
    projectId: openedForeign.projectId,
    trusted: true,
  });
  assert.deepEqual(trustedRes, { projectId: openedForeign.projectId, root: foreignGitDir, trusted: true });
  const afterTrust = await client.request("host.projects.list");
  assert.equal(afterTrust.projects.find(p => p.projectId === openedForeign.projectId)?.trusted, true);

  client.close();
  await server.close();

  const server2 = new HostServer(hostDir);
  servers.push(server2);
  await server2.listen();
  const { client: client2 } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  clients.push(client2);

  const reopenedForeign = await client2.request("host.projects.open", { root: foreignGitDir, mustExist: true });
  assert.equal(reopenedForeign.trusted, true, "explicit user trust persists across host restart");
  const reopenedImported = await client2.request("host.projects.open", { root: preExistingAdeptDir, mustExist: true });
  assert.equal(reopenedImported.trusted, false, "untrusted project stays untrusted across host restart");

  // Revoking trust takes effect immediately.
  const untrustedRes = await client2.request("host.projects.trust.set", {
    projectId: reopenedForeign.projectId,
    trusted: false,
  });
  assert.equal(untrustedRes.trusted, false);
});

test("untrusted foreign git repo fails closed when OS git sandbox is unavailable, and works with SEC-04 hardening once trusted", async t => {
  resetGitDriverCache();
  const base = mkBase();
  const hostDir = path.join(base, "host");
  const foreignRepo = path.join(base, "foreign-repo");
  initGitRepo(foreignRepo);

  // Plant a malicious core.fsmonitor to confirm it never executes either while untrusted or after trusting.
  const marker = path.join(base, "pwned.txt");
  spawnSync(
    "git",
    [
      "-C",
      foreignRepo,
      "config",
      "core.fsmonitor",
      `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'pwned')"`,
    ],
    {
      windowsHide: true,
    },
  );

  const unavailableProbe = (): GitSandboxProbeResult => ({
    available: false,
    driver: "none",
    reason: "sandbox missing in test",
  });
  const server = new HostServer(hostDir, {}, { gitSandboxProbe: unavailableProbe });
  await server.listen();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  t.after(async () => {
    client.close();
    await server.close();
    rmBase(base);
  });

  const opened = await client.request("host.projects.open", { root: foreignRepo });
  assert.equal(opened.trusted, false);

  // Untrusted + unavailable sandbox -> fails closed on both status and diff.
  const stUntrusted = await client.request("workspace.git.status", {}, { projectId: opened.projectId });
  assert.equal(stUntrusted.isGitRepo, false);
  assert.equal(stUntrusted.gitUnavailable, `${GIT_UNAVAILABLE.sandboxUnavailable}: sandbox missing in test`);
  assert.equal(stUntrusted.gitSandboxed, undefined);

  const diffUntrusted = await client.request("workspace.diff.turn", {}, { projectId: opened.projectId });
  assert.equal(diffUntrusted.isGitRepo, false);
  assert.equal(diffUntrusted.gitUnavailable, `${GIT_UNAVAILABLE.sandboxUnavailable}: sandbox missing in test`);
  assert.equal(fs.existsSync(marker), false, "malicious fsmonitor must never execute");

  // Trust the project -> hardened host git succeeds without executing fsmonitor.
  await client.request("host.projects.trust.set", { projectId: opened.projectId, trusted: true });
  const stTrusted = await client.request("workspace.git.status", {}, { projectId: opened.projectId });
  assert.equal(stTrusted.isGitRepo, true);
  assert.equal(stTrusted.gitUnavailable, undefined);
  assert.equal(stTrusted.gitSandboxed, undefined);
  assert.ok(stTrusted.entries.some(e => e.path === "model.py"));

  const diffTrusted = await client.request("workspace.diff.turn", {}, { projectId: opened.projectId });
  assert.equal(diffTrusted.isGitRepo, true);
  assert.match(diffTrusted.diff, /-k = 4/);
  assert.match(diffTrusted.diff, /\+k = 9/);
  assert.equal(fs.existsSync(marker), false, "malicious fsmonitor must still never execute when trusted");
});

test("ScriptSupervisor snapshot git fails closed on untrusted project when OS git sandbox is unavailable", async t => {
  resetGitDriverCache();
  const base = mkBase();
  const hostDir = path.join(base, "host");
  const foreignRepo = path.join(base, "foreign-snapshot-repo");
  initGitRepo(foreignRepo);

  const unavailableProbe = (): GitSandboxProbeResult => ({
    available: false,
    driver: "none",
    reason: "snapshot sandbox missing",
  });
  const server = new HostServer(hostDir, {}, { gitSandboxProbe: unavailableProbe });
  await server.listen();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  t.after(async () => {
    client.close();
    await server.close();
    rmBase(base);
  });

  const opened = await client.request("host.projects.open", { root: foreignRepo });
  assert.equal(opened.trusted, false);

  const probe = probeGitSandbox();
  if (!probe.available) {
    // Still verify via workspace.git.status even if full script execution sandbox is unavailable here.
    const st = await client.request("workspace.git.status", {}, { projectId: opened.projectId });
    assert.equal(st.gitUnavailable, `${GIT_UNAVAILABLE.sandboxUnavailable}: snapshot sandbox missing`);
    return;
  }

  // Start a minimal run: captureFrozenSnapshot uses the host's gitOptionsFor(wsRoot) -> fails closed on gitUnavailable.
  const started = await client.request(
    "exec.run.start",
    {
      spec: {
        attemptId: "snap-untrusted",
        requestId: "snap-untrusted/start",
        entrypointPath: "model.py",
        runtime: "python",
        grant: {},
      },
    },
    { projectId: opened.projectId },
  );
  assert.equal(started.snapshot.git, null);
  assert.equal(started.snapshot.gitUnavailable, `${GIT_UNAVAILABLE.sandboxUnavailable}: snapshot sandbox missing`);

  // Wait for run to finish before trusting and running again.
  for (let i = 0; i < 200; i++) {
    const st = await client.request(
      "exec.run.status",
      { attemptId: "snap-untrusted" },
      { projectId: opened.projectId },
    );
    if (st.lifecycle !== "running" && st.lifecycle !== "requested") break;
    await new Promise(r => setTimeout(r, 50));
  }

  await client.request("host.projects.trust.set", { projectId: opened.projectId, trusted: true });
  const trustedRun = await client.request(
    "exec.run.start",
    {
      spec: {
        attemptId: "snap-trusted",
        requestId: "snap-trusted/start",
        entrypointPath: "model.py",
        runtime: "python",
        grant: {},
      },
    },
    { projectId: opened.projectId },
  );
  assert.equal(trustedRun.snapshot.gitUnavailable, undefined);
  assert.equal(trustedRun.snapshot.git?.isRepo, true);

  for (let i = 0; i < 200; i++) {
    const st = await client.request("exec.run.status", { attemptId: "snap-trusted" }, { projectId: opened.projectId });
    if (st.lifecycle !== "running" && st.lifecycle !== "requested") break;
    await new Promise(r => setTimeout(r, 50));
  }
});

test("untrusted foreign git repo runs workspace.git.status and workspace.diff.turn inside the real OS sandbox", async t => {
  const probe = probeGitSandbox();
  if (!probe.available) {
    t.skip(`OS git sandbox unavailable on this host (${probe.reason ?? "unknown"})`);
    return;
  }
  resetGitDriverCache();
  const base = mkBase();
  const hostDir = path.join(base, "host");
  const foreignRepo = path.join(base, "real-sandbox-repo");
  initGitRepo(foreignRepo);

  const server = new HostServer(hostDir);
  await server.listen();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  t.after(async () => {
    client.close();
    await server.close();
    rmBase(base);
  });

  const opened = await client.request("host.projects.open", { root: foreignRepo });
  assert.equal(opened.trusted, false);

  const st = await client.request("workspace.git.status", {}, { projectId: opened.projectId });
  assert.equal(st.isGitRepo, true);
  assert.equal(st.gitSandboxed, true, "untrusted project git status runs inside OS sandbox");
  assert.ok(st.entries.some(e => e.path === "model.py"));

  const diff = await client.request("workspace.diff.turn", {}, { projectId: opened.projectId });
  assert.equal(diff.isGitRepo, true);
  assert.equal(diff.gitSandboxed, true, "untrusted project git diff runs inside OS sandbox");
  assert.match(diff.diff, /-k = 4/);
  assert.match(diff.diff, /\+k = 9/);

  // After trusting, git runs with SEC-04 host hardening (gitSandboxed omitted).
  await client.request("host.projects.trust.set", { projectId: opened.projectId, trusted: true });
  const stTrusted = await client.request("workspace.git.status", {}, { projectId: opened.projectId });
  assert.equal(stTrusted.isGitRepo, true);
  assert.equal(stTrusted.gitSandboxed, undefined);
});

test("CLI adept trust / untrust updates host trust state and validates missing arguments without starting a host", async t => {
  const base = mkBase();
  const idleHostDir = path.join(base, "idle-host");
  const missingArg = await runCli(idleHostDir, ["trust"]);
  assert.equal(missingArg.status, 1);
  assert.equal(JSON.parse(missingArg.stderr).code, "INVALID_REQUEST");
  assert.equal(fs.existsSync(idleHostDir), false, "missing argument must not start a host");

  const hostDir = path.join(base, "host");
  const foreignDir = path.join(base, "cli-foreign");
  initGitRepo(foreignDir);
  const pre = new Project(foreignDir);
  pre.close();

  const server = new HostServer(hostDir);
  await server.listen();
  t.after(async () => {
    await server.close();
    rmBase(base);
  });

  const trustOut = await runCli(hostDir, ["trust", foreignDir]);
  assert.equal(trustOut.status, 0, trustOut.stderr);
  assert.equal(JSON.parse(trustOut.stdout).trusted, true);

  const untrustOut = await runCli(hostDir, ["untrust", foreignDir]);
  assert.equal(untrustOut.status, 0, untrustOut.stderr);
  assert.equal(JSON.parse(untrustOut.stdout).trusted, false);
});
