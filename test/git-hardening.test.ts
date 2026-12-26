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
  createGitRunner,
  GIT_UNAVAILABLE,
  gitVersionProblem,
  parseGitVersion,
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
  return { ws, marker };
}

function ran(marker: string): string[] {
  return fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").split(/\r?\n/).filter(Boolean) : [];
}

test("workspace status and diff run no command from the repository's own config (SEC-04)", t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec04-ws-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const { ws, marker } = hostileRepo(base);

  const status = getGitStatus(ws);
  const diff = getTurnDiff(ws);
  const fileDiff = getTurnDiff(ws, "model.py");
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

test("status output and branch parsing are unchanged for an ordinary repository (SEC-04)", t => {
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

  const status = getGitStatus(ws);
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
  assert.deepEqual(getGitStatus(notRepo), { isGitRepo: false, branch: null, entries: [] });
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

test("an old git fails closed: no git process, no command from the repository, a reason (SEC-04)", t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec04-old-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const { ws, marker } = hostileRepo(base);
  const old = () => createGitRunner(ws, { gitVersion: "git version 2.30.2" });

  const runner = old();
  assert.equal(runner.unavailable, "git>=2.31 required");
  const direct = runner(["status"]);
  assert.equal(direct.status, null, "the runner must not start git");
  assert.match(String(direct.error), /git>=2\.31 required/);

  assert.deepEqual(getGitStatus(ws, old()), {
    isGitRepo: false,
    branch: null,
    entries: [],
    gitUnavailable: "git>=2.31 required",
  });
  assert.deepEqual(getTurnDiff(ws, undefined, old()), {
    isGitRepo: false,
    diff: "",
    untracked: [],
    gitUnavailable: "git>=2.31 required",
  });
  const project = new Project(ws);
  try {
    const snap = captureFrozenSnapshot(project, ws, "model.py", ["data.json"], old());
    assert.equal(snap.git, null);
    assert.equal(snap.gitUnavailable, "git>=2.31 required");
    assert.equal(snap.entrypoint.origin, "untracked");
  } finally {
    project.close();
  }
  assert.deepEqual(ran(marker), [], "commands from the repository's config were executed");
});

test("a failed driver listing fails closed with a reason (SEC-04)", t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec04-cfg-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const ws = path.join(base, "project");
  git(base, "init", "-q", ws);
  // A config git cannot parse: `git config --list` exits non-zero.
  fs.appendFileSync(path.join(ws, ".git", "config"), "\n[broken\n");

  const runner = createGitRunner(ws);
  assert.equal(runner.unavailable, GIT_UNAVAILABLE.configListingFailed);
  assert.equal(runner(["status"]).status, null, "the runner must not start git");
  assert.deepEqual(getGitStatus(ws), {
    isGitRepo: false,
    branch: null,
    entries: [],
    gitUnavailable: "config listing failed",
  });
  assert.equal(getTurnDiff(ws).gitUnavailable, "config listing failed");
});

test("inherited GIT_DIR, GIT_INDEX_FILE and GIT_CONFIG_PARAMETERS do not redirect or reconfigure git (SEC-04)", t => {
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

  const status = getGitStatus(ws);
  assert.equal(status.isGitRepo, true);
  assert.match(status.branch ?? "", /^(main|master)$/, "status must describe the project, not GIT_DIR");
  assert.ok(status.entries.some(e => e.path === "model.py" && e.status === "M"));
  assert.deepEqual(ran(marker), [], "commands from the repository's or the inherited config were executed");
});
