// When host-config.json cannot be saved, the request fails and nothing changes: the file, the config in memory and the
// permission modes of the live sessions stay the same. When it cannot be used at the start, the host runs with the
// defaults and does not overwrite the file.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { HostConfigStore } from "../apps/server/src/config.ts";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { defaultHostConfig, type HostConfig, type HostConfigSubscribeResult } from "../packages/contracts/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { rpcHost } from "./rpc-fixture.ts";

test("a permission ceiling that could not be saved applies nowhere, and the next try lowers the sessions", async t => {
  const { base, projectId, send, outcome } = await rpcHost(t, () => {});
  const hostDir = path.join(base, "host");
  const file = path.join(hostDir, "host-config.json");
  const aside = path.join(base, "host-config.json");
  /** A folder in the place of the file: the last step of the save fails on every OS. */
  const breakSaving = () => {
    fs.renameSync(file, aside);
    fs.mkdirSync(path.join(file, "x"), { recursive: true });
  };
  const repairSaving = () => {
    fs.rmSync(file, { recursive: true });
    fs.renameSync(aside, file);
  };
  const saved = () => JSON.parse(fs.readFileSync(file, "utf8")) as HostConfig;

  const profile = {
    id: "acp:mock",
    name: "Mock",
    builtin: false,
    tier: "experimental",
    transport: "acp",
    executable: process.execPath,
    arguments: [MOCK_ACP_SCRIPT],
    envRefs: [],
  };
  await send("harness.profile.register", { profile });
  await send("host.config.update", { patch: { maxPermissionCeiling: "auto" } });
  const { sessionId } = await send(
    "harness.session.start",
    { profileId: profile.id, permissionMode: "auto", allowUnverifiedAuth: true },
    { projectId },
  );
  const mode = async () => {
    const { sessions } = await send("harness.session.list", {}, { projectId });
    return sessions.find((s: { sessionId: string }) => s.sessionId === sessionId).permissionMode;
  };
  assert.equal(await mode(), "auto");
  const before: HostConfig = await send("host.config.get", {});
  const lower = { patch: { maxPermissionCeiling: "supervised" }, expectedRevision: before.meta.revision };

  breakSaving();
  assert.equal(await outcome("host.config.update", lower), "SERVICE_ERROR");
  assert.equal(await outcome("host.config.migrateLocalStorage", { reviewerHarness: "codex" }), "SERVICE_ERROR");
  assert.deepEqual(await send("host.config.get", {}), before);
  assert.equal(await mode(), "auto");
  repairSaving();
  assert.deepEqual(saved(), before);
  assert.deepEqual(
    fs.readdirSync(hostDir).filter(name => name.endsWith(".tmp")),
    [],
  );

  // The same request again: nothing of the first try is left in its way.
  const after: HostConfig = await send("host.config.update", lower);
  assert.equal(after.maxPermissionCeiling, "supervised");
  assert.deepEqual(saved(), after);
  assert.equal(await mode(), "supervised");
  const { migrated } = await send("host.config.migrateLocalStorage", { reviewerHarness: "codex" });
  assert.equal(migrated, true);
  assert.equal(saved().reviewerHarness, "codex");
});

for (const step of ["writeFileSync", "fsyncSync", "renameSync"] as const) {
  test(`a save that fails in ${step} leaves the old file and no other`, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-config-save-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new HostConfigStore(dir);
    store.update({ maxPermissionCeiling: "auto" }, { trustedLocal: true });
    const before = store.get();
    const text = fs.readFileSync(store.path, "utf8");

    const failing = t.mock.method(fs, step, () => {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => store.update({ maxPermissionCeiling: "supervised" }), /ENOSPC/);
      assert.throws(() => store.migrateFromLocalStorage({ reviewerHarness: "codex" }), /ENOSPC/);
    } finally {
      failing.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(store.get(), before);
    assert.equal(fs.readFileSync(store.path, "utf8"), text);
    assert.deepEqual(fs.readdirSync(dir), [path.basename(store.path)]);
    assert.equal(store.update({ maxPermissionCeiling: "supervised" }).ceilingLowered, true);
  });
}

/** A folder with this content in host-config.json. */
function hostDirWith(t: { after: (fn: () => void) => void }, content: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-config-load-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "host-config.json");
  fs.writeFileSync(file, content);
  return { dir, file };
}
/** Settings that give more rights than the defaults. */
const LOOSE = { ...defaultHostConfig(), maxPermissionCeiling: "auto", defaultPermissionMode: "auto" };
const modes = ({ maxPermissionCeiling, defaultPermissionMode }: HostConfig) => [
  maxPermissionCeiling,
  defaultPermissionMode,
];

for (const [what, content] of [
  ["is not JSON", JSON.stringify(LOOSE).slice(0, -1)],
  ["is empty", ""],
  ["has a wrong value", JSON.stringify({ ...LOOSE, maxPermissionCeiling: "everything" })],
]) {
  test(`a host-config.json that ${what} is moved aside, and the host starts with the defaults`, t => {
    const { dir, file } = hostDirWith(t, content);
    const store = new HostConfigStore(dir);
    assert.deepEqual(modes(store.get()), ["supervised", "supervised"]);
    const [kept, ...others] = fs.readdirSync(dir);
    assert.deepEqual(others, []);
    assert.match(kept, /^host-config\.json\.invalid-\d{4}-\d{2}-\d{2}T[\d-]+Z$/);

    store.update({ reviewerHarness: "codex" });
    assert.equal(fs.readFileSync(path.join(dir, kept), "utf8"), content);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).reviewerHarness, "codex");
    assert.equal(new HostConfigStore(dir).get().reviewerHarness, "codex");
    assert.equal(fs.readdirSync(dir).length, 2, "a valid file stays where it is");
  });
}

for (const [step, content] of [
  ["readFileSync", JSON.stringify(LOOSE)],
  ["renameSync", "{"],
] as const) {
  test(`a host-config.json is not overwritten when ${step} fails at the start`, t => {
    const { dir, file } = hostDirWith(t, content);
    const failing = t.mock.method(fs, step, () => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    });
    syncBuiltinESMExports();
    let store: HostConfigStore;
    try {
      store = new HostConfigStore(dir);
    } finally {
      failing.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(modes(store.get()), ["supervised", "supervised"]);
    const before = store.get();
    assert.throws(() => store.update({ reviewerHarness: "codex" }), /not saved.*EACCES/);
    assert.throws(() => store.migrateFromLocalStorage({ reviewerHarness: "codex" }), /not saved.*EACCES/);
    assert.deepEqual(store.get(), before);
    assert.equal(fs.readFileSync(file, "utf8"), content);
    assert.deepEqual(fs.readdirSync(dir), ["host-config.json"]);
  });
}

const SECRET = "sk-in-host-config";
const refuseRename = Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" });
type Problem = NonNullable<HostConfigSubscribeResult["configProblem"]>;
const cases: { what: string; put?: (file: string) => void; renameFails?: boolean; kind?: Problem["kind"] }[] = [
  { what: "no file" },
  { what: "a good file", put: file => fs.writeFileSync(file, JSON.stringify(LOOSE)) },
  { what: "an invalid file", put: file => fs.writeFileSync(file, `{"token":"${SECRET}`), kind: "moved" },
  {
    what: "an invalid file that cannot be moved",
    put: file => fs.writeFileSync(file, `{"token":"${SECRET}`),
    renameFails: true,
    kind: "unmovable",
  },
  // A folder in the place of the file cannot be read on any OS.
  { what: "a file that cannot be read", put: file => fs.mkdirSync(file), kind: "unreadable" },
];
for (const { what, put, renameFails, kind } of cases) {
  test(`the host tells a client about ${what}: ${kind ?? "nothing"}`, async t => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-config-problem-"));
    const file = path.join(hostDir, "host-config.json");
    put?.(file);
    const rename = fs.renameSync;
    const failing = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (renameFails && from === file) throw refuseRename;
      rename(from, to);
    });
    syncBuiltinESMExports();
    let server: HostServer;
    try {
      server = new HostServer(hostDir);
    } finally {
      failing.mock.restore();
      syncBuiltinESMExports();
    }
    await server.listen();
    const { client } = await HostClient.connect({ hostDir, transport: "ws", clientKind: "test" });
    t.after(async () => {
      client.close();
      await server.close();
      fs.rmSync(hostDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
    });

    const answer = await client.request<HostConfigSubscribeResult>("host.config.subscribe");
    const { configProblem: problem, config } = answer;
    assert.equal("configProblem" in answer, kind !== undefined);
    assert.equal(problem?.kind, kind);
    assert.deepEqual(modes(config), what === "a good file" ? ["auto", "auto"] : ["supervised", "supervised"]);
    assert.ok(!JSON.stringify(answer).includes(SECRET));
    if (problem?.kind === "moved") {
      assert.equal(path.dirname(problem.file), hostDir);
      assert.match(path.basename(problem.file), /^host-config\.json\.invalid-/);
      assert.ok(fs.readFileSync(problem.file, "utf8").includes(SECRET));
    } else if (problem) {
      assert.equal(problem.file, file);
      assert.equal(problem.error, problem.kind === "unmovable" ? "EACCES" : "EISDIR");
      assert.ok(fs.existsSync(file));
    }
  });
}
