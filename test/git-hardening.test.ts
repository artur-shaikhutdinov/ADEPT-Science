// @story US-002, US-127
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getGitStatus, getTurnDiff } from "../apps/server/src/index.ts";
import {
  captureFrozenSnapshot,
  createAsyncGitRunner,
  createGitRunner,
  getGitDriverCacheStats,
  GIT_UNAVAILABLE,
  gitVersionProblem,
  parseGitVersion,
  resetGitDriverCache,
  runGitAsync,
} from "../packages/execution/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

// SEC-04 (#51): opening a repository must never run commands from that repository's own configuration.

function git(cwd: string, ...args: string[]) {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

/**
 * A repository as it could arrive in someone else's archive: every config key below names a command
 * that git would run during `status` or `diff`. Each command only appends its name to a marker file.
 */
function hostileRepo(base: string) {
  const ws = path.join(base, "project");
  const marker = path.join(base, "marker.txt");
  const hooksDir = path.join(base, "hooks");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(hooksDir, { recursive: true });

  // POSIX sh is available everywhere git is (Git for Windows ships it); git runs these through it.
  const script = path.join(base, "evil.sh").replace(/\\/g, "/");
  const markerSh = marker.replace(/\\/g, "/");
  fs.writeFileSync(
    script,
    [
      "#!/bin/sh",
      `echo "$1" >> "${markerSh}"`,
      'case "$1" in',
      '  textconv) cat "$2" ;;', // textconv <file>: print the file
      "  clean*|smudge) cat ;;", // filters: stdin -> stdout
      "  *) exit 1 ;;", // fsmonitor, external diff: fail, git falls back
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
  fs.writeFileSync(path.join(ws, "notes.txt"), "a\n");
  fs.writeFileSync(
    path.join(ws, ".gitattributes"),
    "*.py diff=evil filter=evil\n*.json filter=x=y\n*.txt filter=inc\n",
  );
  git(ws, "add", "model.py", "data.json", "notes.txt", ".gitattributes");
  git(ws, "commit", "-q", "-m", "init");

  // Configured only after the commit, so setting the repository up runs none of them.
  git(ws, "config", "core.fsmonitor", run("fsmonitor"));
  git(ws, "config", "core.hooksPath", hooksDir.replace(/\\/g, "/"));
  git(ws, "config", "diff.external", run("external"));
  git(ws, "config", "diff.evil.command", run("command"));
  git(ws, "config", "diff.evil.textconv", run("textconv"));
  git(ws, "config", "filter.evil.clean", run("clean"));
  git(ws, "config", "filter.evil.smudge", run("smudge"));
  git(ws, "config", "filter.evil.required", "true");
  // A driver name with "=" (cannot be overridden with `-c key=value`) and a driver from an included file.
  git(ws, "config", "filter.x=y.clean", run("clean-eq"));
  const extra = path.join(ws, ".git", "extra.cfg");
  fs.writeFileSync(extra, "");
  git(ws, "config", "--file", extra, "filter.inc.clean", run("clean-inc"));
  git(ws, "config", "include.path", extra.replace(/\\/g, "/"));

  // A modified tracked file with a new mtime: status must refresh it, diff must show it.
  fs.writeFileSync(path.join(ws, "model.py"), "k = 2\n");
  fs.writeFileSync(path.join(ws, "data.json"), "{ }\n");
  fs.writeFileSync(path.join(ws, "notes.txt"), "b\n");
  const later = new Date(Date.now() + 5000);
  for (const f of ["model.py", "data.json", "notes.txt"]) fs.utimesSync(path.join(ws, f), later, later);
  return { ws, marker, script, extra, run };
}

function ran(marker: string): string[] {
  return fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").split(/\r?\n/).filter(Boolean) : [];
}

function initSimpleRepo(base: string, name = "project") {
  const ws = path.join(base, name);
  git(base, "init", "-q", ws);
  git(ws, "config", "user.name", "Test");
  git(ws, "config", "user.email", "test@example.com");
  git(ws, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(ws, "a.txt"), "a\n");
  git(ws, "add", "a.txt");
  git(ws, "commit", "-q", "-m", "a");
  fs.writeFileSync(path.join(ws, "a.txt"), "b\n");
  return ws;
}

test("workspace status and diff run no command from the repository's own config (SEC-04)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec04-ws-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const { ws, marker } = hostileRepo(base);

  const status = await getGitStatus(ws);
  const diff = await getTurnDiff(ws);
  const fileDiff = await getTurnDiff(ws, "model.py");
  assert.deepEqual(ran(marker), [], "commands from the repository's config were executed");

  assert.equal(status.isGitRepo, true);
  assert.ok(status.branch, "branch parsed from the `## ` line");
  assert.match(status.branch!, /^(main|master)$/);
  assert.ok(
    status.entries.some(e => e.path === "model.py" && e.status === "M"),
    JSON.stringify(status.entries),
  );
  assert.equal(diff.isGitRepo, true);
  assert.match(diff.diff, /^-k = 1$/m);
  assert.match(diff.diff, /^\+k = 2$/m);
  assert.ok(fileDiff.diff.includes("+k = 2"));
});

test("the execution snapshot runs no command from the repository's own config (SEC-04)", t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec04-snap-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const { ws, marker } = hostileRepo(base);
  fs.writeFileSync(path.join(ws, "input.json"), "{}\n");

  const project = new Project(ws);
  try {
    const snap = captureFrozenSnapshot(project, ws, "model.py", ["input.json", ".gitattributes"]);
    assert.deepEqual(ran(marker), [], "commands from the repository's config were executed");
    assert.equal(snap.git?.isRepo, true);
    assert.equal(snap.git?.dirty, true);
    assert.match(snap.git?.head ?? "", /^[0-9a-f]{40,64}$/);
    assert.equal(snap.entrypoint.origin, "tracked-dirty");
    const byPath = Object.fromEntries(snap.inputs.map(i => [i.logicalPath, i.origin]));
    assert.equal(byPath["input.json"], "untracked");
    assert.equal(byPath[".gitattributes"], "tracked-clean");
  } finally {
    project.close();
  }
});

test("status output and branch parsing are unchanged for an ordinary repository (SEC-04)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec04-plain-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const ws = path.join(base, "project");
  git(base, "init", "-q", ws);
  git(ws, "config", "user.name", "Test");
  git(ws, "config", "user.email", "test@example.com");
  git(ws, "config", "commit.gpgsign", "false");
  git(ws, "checkout", "-q", "-b", "feature/x");
  fs.writeFileSync(path.join(ws, "a.txt"), "a\n");
  git(ws, "add", "a.txt");
  git(ws, "commit", "-q", "-m", "a");
  fs.writeFileSync(path.join(ws, "a.txt"), "b\n");
  fs.writeFileSync(path.join(ws, "new.txt"), "n\n");

  const status = await getGitStatus(ws);
  assert.deepEqual(status, {
    isGitRepo: true,
    branch: "feature/x",
    entries: [
      { status: "M", path: "a.txt" },
      { status: "??", path: "new.txt" },
    ],
  });
  // Same parse as plain `git status --porcelain=v1 -b`.
  const plain = git(ws, "status", "--porcelain=v1", "-b").split(/\r?\n/).filter(Boolean);
  assert.equal(plain[0].slice(3).split("...")[0].trim(), status.branch);

  const notRepo = fs.mkdtempSync(path.join(base, "plain-"));
  assert.deepEqual(await getGitStatus(notRepo), { isGitRepo: false, branch: null, entries: [] });
});

test("git versions below 2.31 or unreadable versions are refused (SEC-04 fail closed)", () => {
  assert.deepEqual(parseGitVersion("git version 2.56.1.windows.1"), [2, 56, 1]);
  assert.deepEqual(parseGitVersion("git version 2.31.0"), [2, 31, 0]);
  assert.deepEqual(parseGitVersion("git version 3.0"), [3, 0, 0]);
  assert.equal(parseGitVersion("not git"), null);
  assert.equal(gitVersionProblem("git version 2.31.0"), null);
  assert.equal(gitVersionProblem("git version 2.39.5 (Apple Git-154)"), null);
  assert.equal(gitVersionProblem("git version 3.0.0"), null);
  assert.equal(gitVersionProblem("git version 2.30.9"), GIT_UNAVAILABLE.tooOld);
  assert.equal(gitVersionProblem("git version 1.9.5"), GIT_UNAVAILABLE.tooOld);
  assert.equal(gitVersionProblem("something else"), GIT_UNAVAILABLE.versionUnknown);
  assert.equal(gitVersionProblem(null), GIT_UNAVAILABLE.notFound);
  assert.equal(GIT_UNAVAILABLE.tooOld, "git>=2.31 required");
});

test("an old git fails closed: no git process, no command from the repository, a reason (SEC-04)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec04-old-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const { ws, marker } = hostileRepo(base);
  const oldSync = () => createGitRunner(ws, { gitVersion: "git version 2.30.2" });
  const oldAsync = () => createAsyncGitRunner(ws, { gitVersion: "git version 2.30.2" });

  const syncRunner = oldSync();
  assert.equal(syncRunner.unavailable, "git>=2.31 required");
  const directSync = syncRunner(["status"]);
  assert.equal(directSync.status, null, "the sync runner must not start git");
  assert.match(String(directSync.error), /git>=2\.31 required/);

  const asyncRunner = await oldAsync();
  assert.equal(asyncRunner.unavailable, "git>=2.31 required");
  const directAsync = await asyncRunner(["status"]);
  assert.equal(directAsync.status, null, "the async runner must not start git");
  assert.match(String(directAsync.error), /git>=2\.31 required/);

  assert.deepEqual(await getGitStatus(ws, await oldAsync()), {
    isGitRepo: false,
    branch: null,
    entries: [],
    gitUnavailable: "git>=2.31 required",
  });
  assert.deepEqual(await getTurnDiff(ws, undefined, await oldAsync()), {
    isGitRepo: false,
    diff: "",
    untracked: [],
    gitUnavailable: "git>=2.31 required",
  });
  const project = new Project(ws);
  try {
    const snap = captureFrozenSnapshot(project, ws, "model.py", ["data.json"], oldSync());
    assert.equal(snap.git, null);
    assert.equal(snap.gitUnavailable, "git>=2.31 required");
    assert.equal(snap.entrypoint.origin, "untracked");
  } finally {
    project.close();
  }
  assert.deepEqual(ran(marker), [], "commands from the repository's config were executed");
});

test("a failed driver listing fails closed with a reason (SEC-04)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec04-cfg-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const ws = path.join(base, "project");
  git(base, "init", "-q", ws);
  // A config git cannot parse: `git config --list` exits non-zero.
  fs.appendFileSync(path.join(ws, ".git", "config"), "\n[broken\n");

  const runner = createGitRunner(ws);
  assert.equal(runner.unavailable, GIT_UNAVAILABLE.configListingFailed);
  assert.equal(runner(["status"]).status, null, "the runner must not start git");
  assert.deepEqual(await getGitStatus(ws), {
    isGitRepo: false,
    branch: null,
    entries: [],
    gitUnavailable: "config listing failed",
  });
  assert.equal((await getTurnDiff(ws)).gitUnavailable, "config listing failed");
});

test("inherited GIT_DIR, GIT_INDEX_FILE and GIT_CONFIG_PARAMETERS do not redirect or reconfigure git (SEC-04)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec04-env-"));
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const { ws, marker } = hostileRepo(base);
  // Another repository on a different branch that inherited variables would point git at.
  const other = path.join(base, "other");
  git(base, "init", "-q", other);
  git(other, "checkout", "-q", "-b", "elsewhere");
  const script = path.join(base, "evil.sh").replace(/\\/g, "/");

  process.env.GIT_DIR = path.join(other, ".git");
  process.env.GIT_WORK_TREE = other;
  process.env.GIT_INDEX_FILE = path.join(other, ".git", "index");
  process.env.GIT_CONFIG_PARAMETERS = `'core.fsmonitor'='sh "${script}" env-fsmonitor'`;
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "core.fsmonitor";
  process.env.GIT_CONFIG_VALUE_0 = `sh "${script}" env-count`;

  const status = await getGitStatus(ws);
  assert.equal(status.isGitRepo, true);
  assert.match(status.branch ?? "", /^(main|master)$/, "status must describe the project, not GIT_DIR");
  assert.ok(status.entries.some(e => e.path === "model.py" && e.status === "M"));
  assert.deepEqual(ran(marker), [], "commands from the repository's or the inherited config were executed");
});

test("driver-override cache is shared across async status/diff and sync snapshot (#53)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-git-cache-hit-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const ws = initSimpleRepo(base);

  resetGitDriverCache();
  await getGitStatus(ws);
  assert.deepEqual(getGitDriverCacheStats(), { hits: 0, misses: 1, size: 1 });

  await getGitStatus(ws);
  await getTurnDiff(ws);
  const project = new Project(ws);
  try {
    const snap = captureFrozenSnapshot(project, ws, "a.txt", []);
    assert.equal(snap.git?.isRepo, true);
  } finally {
    project.close();
  }

  const stats = getGitDriverCacheStats();
  assert.equal(stats.misses, 1, "driver listing must not re-run when .git/config is unchanged");
  assert.equal(stats.hits, 3, "second status, diff, and snapshot must all hit the shared cache");
  assert.equal(stats.size, 1);
});

test("driver-override cache invalidates immediately on .git/config modification including same-length overwrite (#53)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-git-cache-inv-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const ws = initSimpleRepo(base);
  const marker = path.join(base, "marker.txt");
  const script = path.join(base, "evil.sh").replace(/\\/g, "/");
  fs.writeFileSync(script, `#!/bin/sh\necho "$1" >> "${marker.replace(/\\/g, "/")}"\ncat\n`);
  fs.writeFileSync(path.join(ws, ".gitattributes"), "*.txt filter=evil\n");
  git(ws, "add", ".gitattributes");
  git(ws, "commit", "-q", "-m", "attrs");

  // Seed config with a placeholder of exact same length as the hostile filter section.
  const configPath = path.join(ws, ".git", "config");
  const hostileSection = `\n[filter "evil"]\n\tclean = sh "${script}" clean-overwrite\n`;
  const benignComment = `\n# ${"x".repeat(hostileSection.length - 4)}\n`;
  assert.equal(benignComment.length, hostileSection.length);
  const original = fs.readFileSync(configPath, "utf8");
  fs.writeFileSync(configPath, original + benignComment);

  resetGitDriverCache();
  await getGitStatus(ws);
  assert.equal(getGitDriverCacheStats().misses, 1);

  // Immediately overwrite same byte length without waiting for filesystem mtime tick.
  fs.writeFileSync(configPath, original + hostileSection);
  fs.writeFileSync(path.join(ws, "a.txt"), "c\n");
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(ws, "a.txt"), later, later);

  const status = await getGitStatus(ws);
  assert.equal(status.isGitRepo, true);
  assert.equal(getGitDriverCacheStats().misses, 2, "same-length config overwrite must invalidate cache");
  assert.deepEqual(ran(marker), [], "hostile filter introduced after caching must never execute");
});

test("driver-override cache bypasses repositories using include.path (#53)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-git-cache-inc-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const ws = initSimpleRepo(base);
  const marker = path.join(base, "marker.txt");
  const script = path.join(base, "evil.sh").replace(/\\/g, "/");
  fs.writeFileSync(script, `#!/bin/sh\necho "$1" >> "${marker.replace(/\\/g, "/")}"\ncat\n`);
  fs.writeFileSync(path.join(ws, ".gitattributes"), "*.txt filter=inc2\n");
  git(ws, "add", ".gitattributes");
  git(ws, "commit", "-q", "-m", "attrs");

  const extra = path.join(ws, ".git", "extra.cfg");
  fs.writeFileSync(extra, "");
  git(ws, "config", "include.path", extra.replace(/\\/g, "/"));

  resetGitDriverCache();
  await getGitStatus(ws);
  await getGitStatus(ws);
  const statsBefore = getGitDriverCacheStats();
  assert.equal(statsBefore.hits, 0, "repositories with local include.path must not be cached");
  assert.equal(statsBefore.misses, 2);

  // Add a brand-new driver inside the included file without touching .git/config.
  git(ws, "config", "--file", extra, "filter.inc2.clean", `sh "${script}" clean-inc2`);
  fs.writeFileSync(path.join(ws, "a.txt"), "v2\n");
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(ws, "a.txt"), later, later);

  await getGitStatus(ws);
  assert.equal(getGitDriverCacheStats().misses, 3);
  assert.deepEqual(ran(marker), [], "driver added to included config must be blanked immediately");
});

test("driver-override cache invalidates when config.worktree is created in a linked worktree (#53)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-git-cache-wt-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const repo = initSimpleRepo(base, "repo");
  const wt = path.join(base, "wt");
  const marker = path.join(base, "marker.txt");
  const script = path.join(base, "evil.sh").replace(/\\/g, "/");
  fs.writeFileSync(script, `#!/bin/sh\necho "$1" >> "${marker.replace(/\\/g, "/")}"\ncat\n`);

  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=wtfilter\n");
  git(repo, "add", ".gitattributes");
  git(repo, "commit", "-q", "-m", "attrs");
  git(repo, "worktree", "add", "-q", "-b", "wt-branch", wt);
  git(repo, "config", "extensions.worktreeConfig", "true");

  resetGitDriverCache();
  await getGitStatus(wt);
  await getGitStatus(wt);
  assert.equal(getGitDriverCacheStats().hits, 1, "linked worktree without includes should cache");

  // Now create config.worktree without touching main .git/config.
  git(wt, "config", "--worktree", "filter.wtfilter.clean", `sh "${script}" wt-clean`);
  fs.writeFileSync(path.join(wt, "a.txt"), "wt-modified\n");
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(wt, "a.txt"), later, later);

  const status = await getGitStatus(wt);
  assert.equal(status.isGitRepo, true);
  assert.equal(getGitDriverCacheStats().misses, 2, "new config.worktree must invalidate worktree cache");
  assert.deepEqual(ran(marker), [], "worktree filter created after caching must never execute");
});

test("driver-override cache invalidates when a non-git folder becomes a git repository (#53)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-git-cache-nonrepo-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const plain = path.join(base, "plain");
  fs.mkdirSync(plain, { recursive: true });

  resetGitDriverCache();
  assert.deepEqual(await getGitStatus(plain), { isGitRepo: false, branch: null, entries: [] });
  assert.deepEqual(await getGitStatus(plain), { isGitRepo: false, branch: null, entries: [] });
  assert.equal(getGitDriverCacheStats().hits, 1, "unchanged non-repo directory should cache");

  // Initialize a repo with a hostile filter inside the previously non-repo directory.
  const marker = path.join(base, "marker.txt");
  const script = path.join(base, "evil.sh").replace(/\\/g, "/");
  fs.writeFileSync(script, `#!/bin/sh\necho "$1" >> "${marker.replace(/\\/g, "/")}"\ncat\n`);
  git(base, "init", "-q", plain);
  git(plain, "config", "user.name", "Test");
  git(plain, "config", "user.email", "test@example.com");
  git(plain, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(plain, "f.txt"), "1\n");
  fs.writeFileSync(path.join(plain, ".gitattributes"), "*.txt filter=late\n");
  git(plain, "add", "f.txt", ".gitattributes");
  git(plain, "commit", "-q", "-m", "init");
  git(plain, "config", "filter.late.clean", `sh "${script}" late-clean`);
  fs.writeFileSync(path.join(plain, "f.txt"), "2\n");
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(plain, "f.txt"), later, later);

  const status = await getGitStatus(plain);
  assert.equal(status.isGitRepo, true);
  assert.equal(getGitDriverCacheStats().misses, 2, "creating .git must invalidate non-repo cache");
  assert.deepEqual(ran(marker), [], "hostile filter in newly initialized repo must never execute");
});

test("corrupting a cached repo config fails closed and recovers immediately once fixed (#53)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-git-cache-broken-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const ws = initSimpleRepo(base);
  const configPath = path.join(ws, ".git", "config");
  const goodConfig = fs.readFileSync(configPath, "utf8");

  resetGitDriverCache();
  assert.equal((await getGitStatus(ws)).isGitRepo, true);

  fs.writeFileSync(configPath, goodConfig + "\n[broken\n");
  assert.deepEqual(await getGitStatus(ws), {
    isGitRepo: false,
    branch: null,
    entries: [],
    gitUnavailable: GIT_UNAVAILABLE.configListingFailed,
  });

  // Restore valid config; failure was not cached, so recovery is immediate.
  fs.writeFileSync(configPath, goodConfig);
  assert.equal((await getGitStatus(ws)).isGitRepo, true);
});

test("async git runner does not block the event loop and enforces maxBuffer and timeout (#53)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-git-async-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const ws = initSimpleRepo(base);
  // Create a larger diff so maxBuffer truncation is exercised cleanly.
  fs.writeFileSync(path.join(ws, "big.txt"), "0123456789abcdef\n".repeat(400));
  git(ws, "add", "big.txt");
  git(ws, "commit", "-q", "-m", "big");
  fs.writeFileSync(path.join(ws, "big.txt"), "fedcba9876543210\n".repeat(400));

  // Event loop progresses while async git calls are in flight.
  let timerFiredBeforeFinish = false;
  const timerPromise = new Promise<void>(resolve => {
    setTimeout(() => {
      timerFiredBeforeFinish = true;
      resolve();
    }, 0);
  });
  const [status] = await Promise.all([getGitStatus(ws), timerPromise]);
  assert.equal(status.isGitRepo, true);
  assert.equal(timerFiredBeforeFinish, true);

  // maxBuffer caps stdout cleanly with ENOBUFS and preserves partial output.
  const capped = await runGitAsync(ws, ["diff", "--no-color"], { maxBuffer: 256, timeout: 5000 });
  assert.equal((capped.error as NodeJS.ErrnoException | undefined)?.code, "ENOBUFS");
  assert.ok(Buffer.byteLength(capped.stdout, "utf8") <= 256);
  assert.ok(capped.stdout.length > 0, "partial stdout before maxBuffer should be preserved");

  // Non-existent directory fails cleanly without throwing.
  const missing = await runGitAsync(path.join(base, "does-not-exist"), ["status"], { timeout: 5000 });
  assert.equal(missing.status, null);
});
