import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { digest } from "../packages/contracts/src/node.ts";
import { reconcileApply, type ApplyIntent } from "../packages/execution/src/worktree-recovery.ts";

test("selective apply recovery preserves partial staging, deletions and untracked edits across a crash", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT ветви "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(root, "emptyconfig"),
    GIT_OPTIONAL_LOCKS: "0",
  };
  const checkout = path.join(root, "primary");
  const branch = path.join(root, "experiment");
  fs.mkdirSync(checkout);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: checkout, env, windowsHide: true, encoding: "utf8" }).trim();
  const put = (name: string, value: string) => fs.writeFileSync(path.join(checkout, name), value);
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  put("model.py", "base");
  put("obsolete", "old");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  put("model.py", "staged");
  git("add", "model.py");
  put("model.py", "author");
  put("notes", "private");
  git("worktree", "add", "-q", "--detach", branch, "HEAD");
  fs.copyFileSync(path.join(checkout, "model.py"), path.join(branch, "model.py"));
  assert.ok(!fs.existsSync(path.join(branch, "notes")));
  fs.writeFileSync(path.join(branch, "model.py"), "agent");
  const names = ["model.py", "obsolete", "new.csv"];
  const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file) : null);
  const snapshot = () => ({
    head: git("rev-parse", "HEAD"),
    indexDigest: digest(fs.readFileSync(path.join(checkout, ".git", "index"))),
    files: new Map(
      names.map(n => {
        const bytes = read(path.join(checkout, n));
        return [n, bytes === null ? null : digest(bytes)] as const;
      }),
    ),
  });
  const before = snapshot();
  const intent: ApplyIntent = {
    before,
    after: new Map([
      ["model.py", digest("agent")],
      ["obsolete", null],
      ["new.csv", digest("data")],
    ]),
  };
  assert.deepEqual(reconcileApply(intent, snapshot()), { state: "unchanged" });
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
 import fs from "node:fs";
 fs.copyFileSync("../experiment/model.py","model.py");
 fs.unlinkSync("obsolete");
 process.exit(73);
 `,
    ],
    { cwd: checkout, env, windowsHide: true },
  );
  assert.equal(child.status, 73);
  assert.deepEqual(reconcileApply(intent, snapshot()), { state: "interrupted", restore: ["model.py", "obsolete"] });
  put("new.csv", "post-crash edit");
  assert.deepEqual(reconcileApply(intent, snapshot()), { state: "conflict", reason: "files", paths: ["new.csv"] });
  assert.equal(fs.readFileSync(path.join(checkout, "new.csv"), "utf8"), "post-crash edit");
  put("new.csv", "data");
  assert.equal(reconcileApply(intent, snapshot()).state, "applied");
  assert.equal(git("show", ":model.py"), "staged");
  assert.equal(fs.readFileSync(path.join(checkout, "notes"), "utf8"), "private");
  git("add", "model.py");
  assert.deepEqual(reconcileApply(intent, snapshot()), { state: "conflict", reason: "index", paths: [] });
});
test("missing evidence cannot be treated as deletion or a successful recovery", () => {
  const before = { head: "a", indexDigest: "i", files: new Map([["x", "a"]]) };
  const intent = { before, after: new Map([["x", null]]) };
  assert.equal(reconcileApply(intent, { ...before, files: new Map() }).state, "conflict");
  assert.equal(reconcileApply(intent, { ...before, head: "b" }).state, "conflict");
  assert.throws(() => reconcileApply({ ...intent, after: new Map() }, before));
  assert.throws(() => reconcileApply({ ...intent, after: new Map([["y", null]]) }, before));
});
