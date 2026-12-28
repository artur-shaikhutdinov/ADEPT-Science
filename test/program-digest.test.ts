// @story US-126, US-127
// The approval of the keys of a custom agent holds for the content of its program. These are the programs that make this
// hard: big ones such as `node.exe`, one that cannot be checked at all, and one that is replaced without a trace.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout } from "node:timers/promises";
import {
  defaultHostConfig,
  type HarnessProfile,
  type HostConfig,
  type ServiceError,
} from "../packages/contracts/src/index.ts";
import {
  buildHarnessEnv,
  checkCredentialGrant,
  computeExecutableDigest,
  probeHarnessProfile,
} from "../packages/harness/src/index.ts";

const MB = 1024 * 1024;
const KEY = "DIGEST_KEY";

/** An agent whose program has this size, and what the settings and a start say about its keys. */
function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-digest-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const program = path.join(dir, "agent.exe");
  const profile: HarnessProfile = {
    id: "acp:big",
    name: "Big",
    builtin: false,
    tier: "experimental",
    transport: "acp",
    executable: program,
    arguments: [],
    envRefs: [KEY],
  };
  /** The rest of the file is zeros: they need no time to write, and on most file systems no space. */
  const write = (content: string, size: number, file = program) => {
    fs.writeFileSync(file, content, { mode: 0o755 });
    fs.truncateSync(file, size);
  };
  const config: HostConfig = defaultHostConfig();
  const probe = () =>
    probeHarnessProfile(profile, { env: { PATH: "" }, homeDir: dir, checkVersion: false }).executableDigest ?? null;
  const settings = () => checkCredentialGrant(profile, probe(), config).problem;
  /** Approves the program as the settings show it now, or with another digest. */
  const approve = (executableDigest = probe()) => {
    const { argumentsDigest } = checkCredentialGrant(profile, executableDigest, config);
    config.profileCredentialGrants[profile.id] = { envRefs: [KEY], executableDigest, argumentsDigest, grantedAt: "x" };
  };
  /** The key that the agent gets, or why it gets none. */
  const start = () => {
    try {
      return buildHarnessEnv(profile, program, { [KEY]: "the-key" }, null, config).env[KEY];
    } catch (err) {
      return ((err as ServiceError).failure.details as { grantProblem: string }).grantProblem;
    }
  };
  return { dir, program, profile, config, write, probe, settings, approve, start };
}

test("the approval of a program over 64 MB does not hold for another one of the same size", t => {
  const { write, settings, approve, start } = setup(t);
  write("one", 90 * MB);
  approve();
  assert.deepEqual([settings(), start()], [null, "the-key"]);
  write("two", 90 * MB);
  assert.deepEqual([settings(), start()], ["executable", "executable"]);
  write("one", 90 * MB);
  assert.deepEqual([settings(), start()], [null, "the-key"]);
});

test("the digest is the SHA-256 of the whole file, however many pieces it is read in", t => {
  const { program } = setup(t);
  const content = Buffer.alloc(2 * MB + 5);
  for (let i = 0; i < content.length; i += 4) content.writeUInt8((i / 4) % 251, i);
  for (const size of [0, 1, MB, MB + 1, content.length]) {
    fs.writeFileSync(program, content.subarray(0, size));
    const expected = createHash("sha256").update(content.subarray(0, size)).digest("hex");
    assert.equal(computeExecutableDigest(program), expected, `${size} bytes`);
  }
});

test("a program that cannot be checked gets no keys, also with an approval that has no digest either", t => {
  const { program, profile, config, write, settings, approve, start, probe } = setup(t);
  const unchecked = ["executable-unchecked", "executable-unchecked"];
  write("one", 256 * MB);
  approve();
  assert.deepEqual([settings(), start()], [null, "the-key"], "the biggest one");

  const states: [what: string, change: () => void][] = [
    ["over the limit", () => fs.truncateSync(program, 256 * MB + 1)],
    ["a folder", () => (fs.rmSync(program), fs.mkdirSync(program))],
    ["not installed", () => fs.rmSync(program, { recursive: true })],
  ];
  const good = config.profileCredentialGrants[profile.id]!;
  for (const [what, change] of states) {
    change();
    assert.equal(probe(), null, what);
    assert.deepEqual([settings(), start()], unchecked, what);
    approve(null);
    assert.deepEqual([settings(), start()], unchecked, `${what}, approved without a digest`);
    delete config.profileCredentialGrants[profile.id];
    assert.deepEqual([settings(), start()], unchecked, `${what}, not approved`);
    config.profileCredentialGrants[profile.id] = good;
  }

  // Installed again, it has its approval back. One from an older version, without a digest, has to be given again.
  write("one", 256 * MB);
  assert.deepEqual([settings(), start()], [null, "the-key"]);
  approve(null);
  assert.deepEqual([settings(), start()], ["executable-unknown", "executable-unknown"]);
});

test("a program that is replaced right after it was looked at is noticed, although its times have not changed", t => {
  const { program, write, settings, approve, start } = setup(t);
  write("one", 100);
  const first = fs.statSync(program, { bigint: true });
  mockFs(
    t,
    "statSync",
    real =>
      (file: string, ...rest: unknown[]) =>
        file === program ? first : real(file, ...rest),
  );
  approve();
  assert.equal(settings(), null);
  write("two", 100);
  assert.equal(settings(), "executable");
  assert.equal(start(), "executable");
});

/** Makes a function of `fs` work in another way for the code under test. */
function mockFs<K extends "openSync" | "readSync" | "statSync">(
  t: TestContext,
  name: K,
  change: (real: any) => unknown,
) {
  const mocked = t.mock.method(fs, name, change(fs[name]) as never);
  syncBuiltinESMExports();
  const restore = () => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  };
  t.after(restore);
  return restore;
}

test("a program that cannot be read, or that grows while it is read, has no digest, and an older one is forgotten", t => {
  const { program, write, settings, approve, start } = setup(t);
  write("one", 100);
  approve();
  assert.deepEqual([settings(), start()], [null, "the-key"]);
  const failing = mockFs(t, "openSync", real => (file: string, ...rest: unknown[]) => {
    if (file === program) throw Object.assign(new Error("locked"), { code: "EBUSY" });
    return real(file, ...rest);
  });
  assert.equal(start(), "executable-unchecked");
  assert.equal(settings(), "executable-unchecked", "the settings say what the start has found");
  failing();
  assert.deepEqual([settings(), start()], [null, "the-key"]);

  let reads = 0;
  const growing = mockFs(t, "readSync", () => (_fd: number, piece: Buffer) => (reads++, piece.length));
  assert.equal(computeExecutableDigest(program), null);
  assert.equal(reads, 257);
  growing();
});

test("the settings read a program again when it has changed, and a start always reads it", async t => {
  const { dir, program, profile, write, probe, settings, approve, start } = setup(t);
  let reads = 0;
  mockFs(t, "openSync", real => (file: string, ...rest: unknown[]) => {
    if (file === program) reads++;
    return real(file, ...rest);
  });
  const readsOf = (work: () => unknown) => {
    reads = 0;
    work();
    return reads;
  };
  write("one", 5 * MB);
  assert.equal(readsOf(probe), 1);
  assert.equal(readsOf(probe), 1, "it has only just changed");
  // From here on every file has been there for a while. Then a change needs a time of its own to be seen.
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 60_000);
  assert.equal(readsOf(probe), 1);
  assert.equal(readsOf(probe), 0);
  approve();
  assert.equal(readsOf(start), 1);
  assert.equal(readsOf(start), 1);

  // Built-in agents are shown all at once, so the host does not read their big programs only for that.
  const builtin = () =>
    probeHarnessProfile({ ...profile, builtin: true }, { env: {}, homeDir: dir, checkVersion: false });
  write("one", 64 * MB);
  assert.equal(readsOf(builtin), 1);
  write("one", 64 * MB + 1);
  assert.equal(readsOf(builtin), 0);
  assert.equal(builtin().executableDigest, null);
  write("one", 5 * MB);

  // The same size and the same time: written in place, and another file that is moved there.
  const then = new Date(2026, 0, 1);
  fs.utimesSync(program, then, then);
  approve();
  assert.equal(settings(), null);
  await setTimeout(50);
  write("two", 5 * MB);
  fs.utimesSync(program, then, then);
  assert.deepEqual([settings(), start()], ["executable", "executable"]);
  approve();
  assert.equal(settings(), null);
  const other = path.join(dir, "other.exe");
  await setTimeout(50);
  write("six", 5 * MB, other);
  fs.utimesSync(other, then, then);
  fs.renameSync(other, program);
  assert.deepEqual([settings(), start()], ["executable", "executable"]);

  // Even if nothing shows the change, the agent gets no key, and then the settings know it, too.
  approve();
  assert.deepEqual([settings(), start()], [null, "the-key"]);
  const old = fs.statSync(program, { bigint: true });
  write("ten", 5 * MB);
  mockFs(
    t,
    "statSync",
    real =>
      (file: string, ...rest: unknown[]) =>
        file === program ? old : real(file, ...rest),
  );
  assert.equal(settings(), null, "the kept digest");
  assert.equal(start(), "executable");
  assert.equal(settings(), "executable");
});
