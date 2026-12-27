// @story US-002, US-127
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getGitStatus, getTurnDiff } from "../apps/server/src/index.ts";
import {
  buildLinuxGitSandboxSpec,
  buildMacosGitSandboxProfile,
  buildWindowsGitSandboxSpec,
  captureFrozenSnapshot,
  createAsyncGitRunner,
  createGitRunner,
  getGitDriverCacheStats,
  GIT_UNAVAILABLE,
  isWinGitRoPathGranted,
  probeGitSandbox,
  resetGitDriverCache,
  resetGitSandboxCache,
  type GitSandboxProbeResult,
} from "../packages/execution/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

function git(cwd: string, ...args: string[]) {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

function ran(marker: string): string[] {
  return fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").split(/\r?\n/).filter(Boolean) : [];
}

function hostileRepo(base: string) {
  const ws = path.join(base, "project");
  const marker = path.join(base, "marker.txt");
  const hooksDir = path.join(base, "hooks");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(hooksDir, { recursive: true });

  const script = path.join(base, "evil.sh").replace(/\\/g, "/");
  const markerSh = marker.replace(/\\/g, "/");
  fs.writeFileSync(
    script,
    [
      "#!/bin/sh",
      `echo "$1" >> "${markerSh}"`,
      'case "$1" in',
      '  textconv) cat "$2" ;;',
      "  clean*|smudge) cat ;;",
      "  *) exit 1 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  const run = (name: string) => `sh "${script}" ${name}`;
  fs.writeFileSync(path.join(hooksDir, "post-index-change"), `#!/bin/sh\necho post-index-change >> "${markerSh}"\n`, {
    mode: 0o755,
  });

  git(base, "init", "-q", ws);
  git(ws, "config", "user.name", "Test");
  git(ws, "config", "user.email", "test@example.com");
  git(ws, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(ws, "model.py"), "k = 1\n");
  fs.writeFileSync(path.join(ws, "data.json"), "{}\n");
  fs.writeFileSync(path.join(ws, ".gitattributes"), "*.py diff=evil filter=evil\n*.json filter=x=y\n");
  git(ws, "add", "model.py", "data.json", ".gitattributes");
  git(ws, "commit", "-q", "-m", "init");

  git(ws, "config", "core.fsmonitor", run("fsmonitor"));
  git(ws, "config", "core.hooksPath", hooksDir.replace(/\\/g, "/"));
  git(ws, "config", "diff.external", run("external"));
  git(ws, "config", "diff.evil.command", run("command"));
  git(ws, "config", "diff.evil.textconv", run("textconv"));
  git(ws, "config", "filter.evil.clean", run("clean"));
  git(ws, "config", "filter.evil.smudge", run("smudge"));
  git(ws, "config", "filter.evil.required", "true");
  git(ws, "config", "filter.x=y.clean", run("clean-eq"));

  fs.writeFileSync(path.join(ws, "model.py"), "k = 2\n");
  fs.writeFileSync(path.join(ws, "data.json"), "{ }\n");
  const later = new Date(Date.now() + 5000);
  for (const f of ["model.py", "data.json"]) fs.utimesSync(path.join(ws, f), later, later);
  return { ws, marker };
}

test("sandbox: required fails closed when OS sandbox is unavailable (#53)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-gitsb-failclosed-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const { ws, marker } = hostileRepo(base);

  const unavailableProbe = (): GitSandboxProbeResult => ({
    available: false,
    driver: "none",
    reason: "sandbox binary missing",
  });

  const syncRunner = createGitRunner(ws, { sandbox: "required", sandboxProbe: unavailableProbe });
  assert.equal(syncRunner.sandboxDriver, "none");
  assert.equal(syncRunner.unavailable, `${GIT_UNAVAILABLE.sandboxUnavailable}: sandbox binary missing`);
  assert.equal(syncRunner(["status"]).status, null);

  const asyncRunner = await createAsyncGitRunner(ws, { sandbox: "required", sandboxProbe: unavailableProbe });
  assert.equal(asyncRunner.sandboxDriver, "none");
  assert.equal(asyncRunner.unavailable, `${GIT_UNAVAILABLE.sandboxUnavailable}: sandbox binary missing`);
  assert.equal((await asyncRunner(["status"])).status, null);

  assert.deepEqual(await getGitStatus(ws, asyncRunner), {
    isGitRepo: false,
    branch: null,
    entries: [],
    gitUnavailable: `${GIT_UNAVAILABLE.sandboxUnavailable}: sandbox binary missing`,
  });
  assert.deepEqual(await getTurnDiff(ws, undefined, asyncRunner), {
    isGitRepo: false,
    diff: "",
    untracked: [],
    gitUnavailable: `${GIT_UNAVAILABLE.sandboxUnavailable}: sandbox binary missing`,
  });

  const project = new Project(ws);
  try {
    const snap = captureFrozenSnapshot(project, ws, "model.py", ["data.json"], syncRunner);
    assert.equal(snap.git, null);
    assert.equal(snap.gitUnavailable, `${GIT_UNAVAILABLE.sandboxUnavailable}: sandbox binary missing`);
  } finally {
    project.close();
  }
  assert.deepEqual(ran(marker), [], "hostile commands must never execute when sandbox is unavailable");
});

test("sandbox: required permits only read-only subcommands (#53)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-gitsb-allowlist-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const plain = path.join(base, "plain");
  fs.mkdirSync(plain, { recursive: true });

  const fakeProbe = (): GitSandboxProbeResult => ({
    available: true,
    driver: "bwrap",
    bwrap: "/usr/bin/bwrap",
    gitExe: "/usr/bin/git",
  });

  resetGitDriverCache();
  const syncRunner = createGitRunner(plain, { sandbox: "required", sandboxProbe: fakeProbe });
  const asyncRunner = await createAsyncGitRunner(plain, { sandbox: "required", sandboxProbe: fakeProbe });
  assert.equal(syncRunner.unavailable, null);
  assert.equal(asyncRunner.unavailable, null);
  assert.equal(syncRunner.sandboxDriver, "bwrap");
  assert.equal(asyncRunner.sandboxDriver, "bwrap");

  for (const sub of ["commit", "checkout", "config", "gc", "init", "push"]) {
    const sr = syncRunner([sub]);
    assert.equal(sr.status, null, `sync runner must refuse ${sub}`);
    assert.match(String(sr.error), /only permits read-only subcommands/);

    const ar = await asyncRunner([sub]);
    assert.equal(ar.status, null, `async runner must refuse ${sub}`);
    assert.match(String(ar.error), /only permits read-only subcommands/);
  }
});

test("per-OS git sandbox builders enforce read-only mounts, no network, and safe env (#53)", () => {
  const linux = buildLinuxGitSandboxSpec({
    bwrap: "/usr/bin/bwrap",
    gitExe: "/usr/bin/git",
    realRoot: "/tmp/untrusted/repo",
    roDirs: ["/tmp/untrusted/repo"],
    gitArgs: ["--no-pager", "-C", "/tmp/untrusted/repo", "status"],
    configEntries: [["core.fsmonitor", "false"]],
    systemRoDirs: ["/usr", "/bin"],
  });
  assert.equal(linux.driver, "bwrap");
  assert.ok(linux.args.includes("--unshare-net"));
  assert.ok(linux.args.includes("--clearenv"));
  // Project ro-bind must come AFTER --tmpfs /tmp so temp repos mount cleanly without exposing host /tmp.
  const tmpfsIdx = linux.args.indexOf("--tmpfs");
  const repoBindIdx = linux.args.indexOf("/tmp/untrusted/repo");
  assert.ok(tmpfsIdx >= 0 && repoBindIdx > tmpfsIdx);
  assert.ok(linux.args.includes("safe.directory"));
  assert.ok(linux.args.includes("/work-home"));
  assert.deepEqual(linux.env, {});

  const macProfile = buildMacosGitSandboxProfile({
    roDirs: ["/private/tmp/untrusted/repo"],
    gitRuntimeRoDirs: ["/Applications/Xcode.app/Contents/Developer/usr"],
  });
  assert.match(macProfile, /\(deny default\)/);
  assert.match(macProfile, /\(deny network\*\)/);
  assert.match(macProfile, /\(subpath "\/private\/tmp\/untrusted\/repo"\)/);
  assert.match(macProfile, /\(subpath "\/Applications\/Xcode\.app\/Contents\/Developer\/usr"\)/);
  assert.ok(!macProfile.includes("file-write*\n"), "repo must never be writable in macOS profile");

  let granted = false;
  const winFirst = buildWindowsGitSandboxSpec({
    helper: "C:\\adept\\adept-win-sandbox.exe",
    gitExe: "C:\\Program Files\\Git\\ucrt64\\bin\\git.exe",
    realRoot: "C:\\repos\\untrusted",
    roDirs: ["C:\\repos\\untrusted"],
    gitArgs: ["--no-pager", "-C", "C:\\repos\\untrusted", "status"],
    configEntries: [["core.fsmonitor", "false"]],
    scratchDir: "C:\\temp\\adept-git-ac",
    scratchAlreadyGranted: false,
    isRoGranted: () => granted,
    onGranted: () => {
      granted = true;
    },
  });
  assert.equal(winFirst.driver, "win-job-appcontainer");
  assert.ok(winFirst.args.includes("--no-stdin-cancel"));
  assert.ok(winFirst.args.includes("--appcontainer"));
  assert.ok(winFirst.args.includes("--ro"));
  assert.ok(winFirst.args.includes("--rw"));
  assert.ok(winFirst.args.some(a => a === "GIT_CONFIG_KEY_1=safe.directory" || a === "GIT_CONFIG_VALUE_1=*"));
  assert.ok((winFirst.timeoutHeadroomMs ?? 0) > 0);
  winFirst.onSpawnComplete?.(false);
  assert.equal(granted, true);

  // Second call for the same repo omits both --ro and --rw.
  const winSecond = buildWindowsGitSandboxSpec({
    helper: "C:\\adept\\adept-win-sandbox.exe",
    gitExe: "C:\\Program Files\\Git\\ucrt64\\bin\\git.exe",
    realRoot: "C:\\repos\\untrusted",
    roDirs: ["C:\\repos\\untrusted"],
    gitArgs: ["--no-pager", "-C", "C:\\repos\\untrusted", "status"],
    configEntries: [["core.fsmonitor", "false"]],
    scratchDir: "C:\\temp\\adept-git-ac",
    scratchAlreadyGranted: true,
    isRoGranted: () => granted,
  });
  assert.ok(!winSecond.args.includes("--ro"), "subsequent Windows call must not repeat --ro");
  assert.ok(!winSecond.args.includes("--rw"), "subsequent Windows call must not repeat --rw");
  assert.equal(winSecond.timeoutHeadroomMs, undefined);
});

const liveProbe = probeGitSandbox();

test(
  "live OS sandbox: hostile repo status, diff, and snapshot succeed with zero executed config commands (#53)",
  { skip: !liveProbe.available ? `OS git sandbox unavailable: ${liveProbe.reason}` : false },
  async t => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-gitsb-live-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
    const { ws, marker } = hostileRepo(base);
    fs.writeFileSync(path.join(ws, "input.json"), "{}\n");

    resetGitDriverCache();
    resetGitSandboxCache();
    const asyncRunner = await createAsyncGitRunner(ws, { sandbox: "required" });
    assert.equal(asyncRunner.unavailable, null);
    assert.equal(asyncRunner.sandboxDriver, liveProbe.driver);

    const status = await getGitStatus(ws, asyncRunner);
    const diff = await getTurnDiff(ws, undefined, asyncRunner);
    const fileDiff = await getTurnDiff(ws, "model.py", asyncRunner);
    assert.deepEqual(ran(marker), [], "hostile repo config must never execute inside sandbox");

    assert.equal(status.isGitRepo, true);
    assert.match(status.branch ?? "", /^(main|master)$/);
    assert.ok(status.entries.some(e => e.path === "model.py" && e.status === "M"));
    assert.equal(diff.isGitRepo, true);
    assert.match(diff.diff, /^-k = 1$/m);
    assert.match(diff.diff, /^\+k = 2$/m);
    assert.ok(fileDiff.diff.includes("+k = 2"));

    const syncRunner = createGitRunner(ws, { sandbox: "required" });
    assert.equal(syncRunner.unavailable, null);
    assert.equal(syncRunner.sandboxDriver, liveProbe.driver);
    const project = new Project(ws);
    try {
      const snap = captureFrozenSnapshot(project, ws, "model.py", ["input.json", ".gitattributes"], syncRunner);
      assert.deepEqual(ran(marker), []);
      assert.equal(snap.git?.isRepo, true);
      assert.equal(snap.git?.dirty, true);
      assert.equal(snap.entrypoint.origin, "tracked-dirty");
    } finally {
      project.close();
    }

    // Shared driver-override cache hit across async and sync sandboxed runners.
    const stats = getGitDriverCacheStats();
    assert.equal(stats.misses, 1, "sandboxed sync runner should hit cache populated by async runner");
    assert.ok(stats.hits >= 1);

    if (process.platform === "win32") {
      assert.equal(isWinGitRoPathGranted(ws), true, "Windows repo path should be recorded as granted after first run");
    }
  },
);

test(
  "live OS sandbox: non-repo directory, subdirectory, and linked worktree work cleanly (#53)",
  { skip: !liveProbe.available ? `OS git sandbox unavailable: ${liveProbe.reason}` : false },
  async t => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-gitsb-modes-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));

    // 1. Plain non-repo directory reports isGitRepo: false without gitUnavailable.
    const plain = path.join(base, "plain");
    fs.mkdirSync(plain, { recursive: true });
    resetGitDriverCache();
    const plainRunner = await createAsyncGitRunner(plain, { sandbox: "required" });
    assert.equal(plainRunner.unavailable, null);
    assert.deepEqual(await getGitStatus(plain, plainRunner), { isGitRepo: false, branch: null, entries: [] });

    // 2. Subdirectory and linked worktree inside sandbox.
    const repo = path.join(base, "repo");
    const sub = path.join(repo, "sub");
    const wt = path.join(base, "wt");
    git(base, "init", "-q", repo);
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "commit.gpgsign", "false");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, "f.txt"), "one\n");
    git(repo, "add", "sub/f.txt");
    git(repo, "commit", "-q", "-m", "init");
    git(repo, "worktree", "add", "-q", "-b", "wt-sb", wt);
    fs.writeFileSync(path.join(sub, "f.txt"), "two\n");
    fs.writeFileSync(path.join(wt, "sub", "f.txt"), "three\n");

    const subStatus = await getGitStatus(sub, await createAsyncGitRunner(sub, { sandbox: "required" }));
    assert.equal(subStatus.isGitRepo, true);
    assert.ok(subStatus.entries.some(e => e.path.endsWith("f.txt") && e.status === "M"));

    const wtStatus = await getGitStatus(wt, await createAsyncGitRunner(wt, { sandbox: "required" }));
    assert.equal(wtStatus.isGitRepo, true);
    assert.equal(wtStatus.branch, "wt-sb");
    assert.ok(wtStatus.entries.some(e => e.path.endsWith("f.txt") && e.status === "M"));
  },
);

test(
  "live OS sandbox: kernel refuses filesystem writes to the mounted repository (#53)",
  { skip: !liveProbe.available ? `OS git sandbox unavailable: ${liveProbe.reason}` : false },
  t => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-gitsb-ro-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
    const ws = path.join(base, "repo");
    git(base, "init", "-q", ws);
    const realWs = fs.realpathSync(ws);
    const forbidden = path.join(realWs, "should-not-exist.txt");

    // Probe write denial using the exact same OS sandbox wrapper that protects git.
    if (liveProbe.driver === "bwrap" && liveProbe.bwrap) {
      const spec = buildLinuxGitSandboxSpec({
        bwrap: liveProbe.bwrap,
        gitExe: "/bin/sh",
        realRoot: realWs,
        roDirs: [realWs],
        gitArgs: ["-c", `echo pwn > "${forbidden}"`],
        configEntries: [],
      });
      const res = spawnSync(spec.command, spec.args, { encoding: "utf8", env: spec.env, timeout: 5000 });
      assert.notEqual(res.status, 0, "bwrap must refuse writes to ro-bound repository");
    } else if (liveProbe.driver === "seatbelt") {
      const profile = buildMacosGitSandboxProfile({ roDirs: [realWs] });
      const res = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", `echo pwn > "${forbidden}"`], {
        encoding: "utf8",
        timeout: 5000,
      });
      assert.notEqual(res.status, 0, "sandbox-exec must refuse writes to read-only repository");
    } else if (liveProbe.driver === "win-job-appcontainer" && liveProbe.winHelper) {
      const cmdExe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
      const spec = buildWindowsGitSandboxSpec({
        helper: liveProbe.winHelper,
        gitExe: cmdExe,
        realRoot: realWs,
        roDirs: [realWs],
        gitArgs: ["/c", `echo pwn > "${forbidden}"`],
        configEntries: [],
        timeoutMs: 5000,
      });
      const res = spawnSync(spec.command, spec.args, {
        encoding: "utf8",
        cwd: spec.cwd,
        env: spec.env,
        windowsHide: true,
        timeout: 5000 + (spec.timeoutHeadroomMs ?? 0),
      });
      assert.notEqual(res.status, 0, "Windows AppContainer must refuse writes to --ro repository");
    }
    assert.equal(fs.existsSync(forbidden), false, "sandboxed write attempt must not create file on disk");
  },
);
