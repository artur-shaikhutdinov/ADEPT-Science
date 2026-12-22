import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { syncBuiltinESMExports } from "node:module";
import { createRequire } from "node:module";
import { Project } from "../packages/storage/src/index.ts";
import { ensureHost, HostClient, HostServer } from "../apps/server/src/index.ts";
import { ProjectRegistryStore } from "../apps/server/src/project-registry.ts";
import type { HostRecentProject, HostRestoreReport } from "../packages/contracts/src/index.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type ProjectsList = {
  projects: Array<{ projectId: string; root: string; sequence: number }>;
  recent: HostRecentProject[];
  restore: HostRestoreReport;
  registryError?: string;
};

type RunningHost = {
  server: HostServer;
  client: HostClient;
  report: HostRestoreReport;
  stop: () => Promise<void>;
};

/** Starts a host the way daemon.ts does: constructor (host lock), restoreProjects(), then listen(). */
async function startHost(hostDir: string, restore = true): Promise<RunningHost> {
  const server = new HostServer(hostDir);
  const report = restore ? server.restoreProjects() : { at: null, skipped: [] };
  await server.listen();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  let stopped = false;
  return {
    server,
    client,
    report,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      client.close();
      await server.close();
    },
  };
}

/** A temp base dir; `defer` callbacks run in reverse order before the dir is removed. */
function makeBase(t: { after: (fn: () => unknown) => void }, prefix: string) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const deferred: Array<() => unknown> = [];
  t.after(async () => {
    for (const fn of deferred.reverse()) {
      try {
        await fn();
      } catch {
        // Best-effort cleanup.
      }
    }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  return { base, hostDir: path.join(base, "host"), defer: (fn: () => unknown) => void deferred.push(fn) };
}

const list = (client: HostClient) => client.request<ProjectsList>("host.projects.list");
const sameRoot = (a: string, b: string) =>
  process.platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : a === b;
const recentOf = (l: ProjectsList, root: string) => l.recent.find(r => sameRoot(r.root, root));

test("FUN-03: open projects are reopened with the same projectId after a host restart", async t => {
  const { base, hostDir, defer } = makeBase(t, "adept-fun03-restore-");
  const rootA = path.join(base, "alpha");
  const rootB = path.join(base, "beta");

  const first = await startHost(hostDir);
  defer(() => first.stop());
  assert.deepEqual(first.report.skipped, []);
  const a = await first.client.request("host.projects.open", { root: rootA });
  const b = await first.client.request("host.projects.open", { root: rootB });
  await first.stop();

  const registry = JSON.parse(fs.readFileSync(path.join(hostDir, "projects.json"), "utf8"));
  assert.equal(registry.schema, 1);
  assert.deepEqual(
    registry.open.map((e: any) => e.projectId),
    [a.projectId, b.projectId],
  );

  const second = await startHost(hostDir);
  defer(() => second.stop());
  // restoreProjects() ran before listen(), so the first client already sees both projects.
  assert.ok(second.report.at);
  assert.deepEqual(second.report.skipped, []);
  const l = await list(second.client);
  assert.deepEqual(l.projects.map(p => p.projectId).sort(), [a.projectId, b.projectId].sort());
  assert.equal(l.restore.at, second.report.at);
  assert.deepEqual(l.restore.skipped, []);
  assert.equal(l.registryError, undefined);
  assert.equal(recentOf(l, rootB)?.isOpen, true);
  assert.equal(recentOf(l, rootB)?.available, true);
  // MRU: B was opened last.
  assert.equal(l.recent[0].projectId, b.projectId);
});

test("FUN-03: an explicit close leaves the reopen set but stays in recent; shutdown keeps the set", async t => {
  const { base, hostDir, defer } = makeBase(t, "adept-fun03-close-");
  const rootA = path.join(base, "alpha");
  const rootB = path.join(base, "beta");

  const first = await startHost(hostDir);
  defer(() => first.stop());
  const a = await first.client.request("host.projects.open", { root: rootA });
  const b = await first.client.request("host.projects.open", { root: rootB });
  await first.client.request("host.projects.close", { projectId: a.projectId });
  const afterClose = await list(first.client);
  assert.equal(recentOf(afterClose, rootA)?.isOpen, false);
  assert.equal(recentOf(afterClose, rootA)?.available, true);
  assert.ok(recentOf(afterClose, rootA)?.closedAt);
  await first.stop();

  const second = await startHost(hostDir);
  defer(() => second.stop());
  const l = await list(second.client);
  assert.deepEqual(
    l.projects.map(p => p.projectId),
    [b.projectId],
  );
  const recentA = recentOf(l, rootA);
  assert.ok(recentA, "closed project stays in recent");
  assert.equal(recentA.projectId, a.projectId);
  assert.equal(recentA.isOpen, false);
  assert.equal(recentA.available, true);
  assert.ok(recentA.closedAt);
  assert.deepEqual(l.restore.skipped, []);

  // A closed, available recent reopens with mustExist and keeps its projectId.
  const reopened = await second.client.request("host.projects.open", { root: rootA, mustExist: true });
  assert.equal(reopened.projectId, a.projectId);
  const l2 = await list(second.client);
  assert.equal(recentOf(l2, rootA)?.isOpen, true);
  assert.equal(recentOf(l2, rootA)?.closedAt, undefined);
  assert.equal(l2.recent[0].projectId, a.projectId);
});

test("FUN-03: a missing root or a root without .adept/project.json is skipped and never created", async t => {
  const { base, hostDir, defer } = makeBase(t, "adept-fun03-missing-");
  const gone = path.join(base, "gone");
  const emptied = path.join(base, "emptied");
  const kept = path.join(base, "kept");

  const first = await startHost(hostDir);
  defer(() => first.stop());
  const g = await first.client.request("host.projects.open", { root: gone });
  const e = await first.client.request("host.projects.open", { root: emptied });
  const k = await first.client.request("host.projects.open", { root: kept });
  await first.stop();

  fs.rmSync(gone, { recursive: true, force: true });
  fs.rmSync(path.join(emptied, ".adept"), { recursive: true, force: true });

  const second = await startHost(hostDir);
  defer(() => second.stop());
  assert.equal(fs.existsSync(gone), false, "a missing root is not recreated");
  assert.equal(fs.existsSync(path.join(emptied, ".adept")), false, "a missing .adept is not recreated");

  const skips = new Map(second.report.skipped.map(s => [s.projectId, s]));
  assert.equal(skips.get(g.projectId)?.code, "PROJECT_NOT_FOUND");
  assert.equal(skips.get(e.projectId)?.code, "PROJECT_NOT_FOUND");
  assert.ok(sameRoot(skips.get(g.projectId)!.root, gone));
  assert.equal(skips.has(k.projectId), false);

  const l = await list(second.client);
  assert.deepEqual(
    l.projects.map(p => p.projectId),
    [k.projectId],
  );
  assert.deepEqual(l.restore.skipped.map(s => s.projectId).sort(), [g.projectId, e.projectId].sort());
  assert.equal(recentOf(l, gone)?.available, false);
  assert.equal(recentOf(l, gone)?.isOpen, false);
  assert.equal(recentOf(l, emptied)?.available, false);

  // A skipped entry leaves the reopen set: it is not retried on the next start.
  const registry = JSON.parse(fs.readFileSync(path.join(hostDir, "projects.json"), "utf8"));
  assert.deepEqual(
    registry.open.map((x: any) => x.projectId),
    [k.projectId],
  );
  assert.equal(registry.recent.length, 3);
});

test("FUN-03: a root whose project.json holds another projectId is skipped and left untouched", async t => {
  const { base, hostDir, defer } = makeBase(t, "adept-fun03-mismatch-");
  const rootA = path.join(base, "alpha");

  const first = await startHost(hostDir);
  defer(() => first.stop());
  const a = await first.client.request("host.projects.open", { root: rootA });
  await first.stop();

  const identity = path.join(rootA, ".adept", "project.json");
  const otherId = randomUUID();
  const replaced = JSON.stringify({ schema: 2, projectId: otherId, journalFormat: "segmented" });
  fs.writeFileSync(identity, replaced);

  const second = await startHost(hostDir);
  defer(() => second.stop());
  assert.equal(second.report.skipped.length, 1);
  assert.equal(second.report.skipped[0].code, "PROJECT_MISMATCH");
  assert.equal(second.report.skipped[0].projectId, a.projectId);
  const l = await list(second.client);
  assert.deepEqual(l.projects, []);
  assert.equal(fs.readFileSync(identity, "utf8"), replaced, "the directory's project identity is untouched");

  // The recent row is unavailable, and reopening it with its projectId does not open the other project.
  assert.equal(recentOf(l, rootA)?.available, false);
  await assert.rejects(
    second.client.request("host.projects.open", { root: rootA, mustExist: true, expectedProjectId: a.projectId }),
    (e: any) => e?.failure?.code === "PROJECT_MISMATCH",
  );
  assert.deepEqual((await list(second.client)).projects, []);
  assert.equal(fs.readFileSync(identity, "utf8"), replaced);
});

/** Polls host.projects.list until `pick` returns true (recent availability is checked in the background). */
async function untilList(client: HostClient, pick: (l: ProjectsList) => boolean, label: string) {
  const deadline = Date.now() + 10_000;
  let last: ProjectsList | undefined;
  while (Date.now() < deadline) {
    last = await list(client);
    if (pick(last)) return last;
    await wait(50);
  }
  assert.fail(label + " timed out: " + JSON.stringify(last?.recent));
}

test("FUN-03: closed recents whose folder is gone or replaced become unavailable (checked off the event loop)", async t => {
  const { base, hostDir, defer } = makeBase(t, "adept-fun03-avail-");
  const host = await startHost(hostDir);
  defer(() => host.stop());
  const rootA = path.join(base, "alpha");
  const rootB = path.join(base, "beta");
  const sampleRoot = path.join(hostDir, "samples", "scientific-artifact-gallery");
  const a = await host.client.request("host.projects.open", { root: rootA });
  const b = await host.client.request("host.projects.open", { root: rootB });
  const g = await host.client.request("host.projects.open", { root: sampleRoot });
  for (const id of [a.projectId, b.projectId, g.projectId]) {
    await host.client.request("host.projects.close", { projectId: id });
  }
  assert.equal(recentOf(await list(host.client), sampleRoot)?.sampleKind, "gallery");
  await untilList(host.client, l => l.recent.every(r => r.available), "closed recents available");

  fs.rmSync(rootA, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  fs.rmSync(sampleRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  fs.writeFileSync(
    path.join(rootB, ".adept", "project.json"),
    JSON.stringify({ schema: 2, projectId: randomUUID(), journalFormat: "segmented" }),
  );
  // A fresh host has no cached flags: the first list offers the rows, background checks then settle them.
  await host.stop();
  const host2 = await startHost(hostDir);
  defer(() => host2.stop());
  const l = await untilList(
    host2.client,
    x => !recentOf(x, rootA)?.available && !recentOf(x, rootB)?.available && !recentOf(x, sampleRoot)?.available,
    "gone, replaced and deleted-sample recents unavailable",
  );
  assert.equal(fs.existsSync(rootA), false);
  assert.equal(fs.existsSync(sampleRoot), false, "listing never recreates a sample");
  assert.equal(l.recent.length, 3);
  await assert.rejects(
    host2.client.request("host.projects.open", { root: rootA, mustExist: true, expectedProjectId: a.projectId }),
    (e: any) => e?.failure?.code === "PROJECT_NOT_FOUND",
  );
  assert.equal(fs.existsSync(rootA), false);
});

test("FUN-03: Project with expectedProjectId creates nothing and checks the identity under the writer lock", t => {
  const { base, defer } = makeBase(t, "adept-fun03-storage-");
  const missing = path.join(base, "missing");
  assert.throws(
    () => new Project(missing, undefined, undefined, { expectedProjectId: randomUUID() }),
    (e: any) => e?.failure?.code === "PROJECT_NOT_FOUND",
  );
  assert.equal(fs.existsSync(missing), false);

  const bare = path.join(base, "bare");
  fs.mkdirSync(path.join(bare, ".adept"), { recursive: true });
  assert.throws(
    () => new Project(bare, undefined, undefined, { expectedProjectId: randomUUID() }),
    (e: any) => e?.failure?.code === "PROJECT_NOT_FOUND",
  );
  assert.equal(fs.existsSync(path.join(bare, ".adept", "project.json")), false);

  const real = new Project(path.join(base, "real"));
  const id = real.projectId;
  real.close();
  assert.throws(
    () => new Project(path.join(base, "real"), undefined, undefined, { expectedProjectId: randomUUID() }),
    (e: any) => e?.failure?.code === "PROJECT_MISMATCH",
  );
  const reopened = new Project(path.join(base, "real"), undefined, undefined, { expectedProjectId: id });
  defer(() => reopened.close());
  assert.equal(reopened.projectId, id);
});

test("FUN-03: a registry that cannot be read or moved aside is never overwritten", t => {
  const { base, hostDir } = makeBase(t, "adept-fun03-readonly-");
  fs.mkdirSync(hostDir, { recursive: true });
  const file = path.join(hostDir, "projects.json");
  fs.writeFileSync(file, "{ broken");
  const nodeFs = createRequire(import.meta.url)("node:fs") as typeof fs;
  const rename = nodeFs.renameSync;
  nodeFs.renameSync = () => {
    throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  };
  syncBuiltinESMExports();
  let store: ProjectRegistryStore;
  try {
    store = new ProjectRegistryStore(hostDir);
  } finally {
    nodeFs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.match(store.error ?? "", /left unchanged/);
  store.recordOpen(path.join(base, "alpha"), randomUUID());
  assert.equal(fs.readFileSync(file, "utf8"), "{ broken", "the original file is kept");
  assert.equal(store.openEntries().length, 1, "the in-memory list still works");
  assert.match(store.error ?? "", /left unchanged/);
});

test("FUN-03: a root locked by another writer is skipped with PROJECT_LOCKED and opens once released", async t => {
  const { base, hostDir, defer } = makeBase(t, "adept-fun03-locked-");
  const rootA = path.join(base, "alpha");
  const rootB = path.join(base, "beta");

  const first = await startHost(hostDir);
  defer(() => first.stop());
  const a = await first.client.request("host.projects.open", { root: rootA });
  const b = await first.client.request("host.projects.open", { root: rootB });
  await first.stop();

  const holder = new Project(rootA);
  let holderOpen = true;
  defer(() => {
    if (holderOpen) holder.close();
  });
  const started = Date.now();
  const second = await startHost(hostDir);
  defer(() => second.stop());
  assert.ok(Date.now() - started < 10_000, "the host does not wait on the lock");
  assert.equal(second.report.skipped.length, 1);
  assert.equal(second.report.skipped[0].code, "PROJECT_LOCKED");
  assert.equal(second.report.skipped[0].projectId, a.projectId);
  let l = await list(second.client);
  assert.deepEqual(
    l.projects.map(p => p.projectId),
    [b.projectId],
  );
  assert.equal(recentOf(l, rootA)?.available, true);

  holder.close();
  holderOpen = false;
  const reopened = await second.client.request("host.projects.open", { root: rootA, mustExist: true });
  assert.equal(reopened.projectId, a.projectId);
  l = await list(second.client);
  assert.equal(l.projects.length, 2);
});

test("FUN-03: projects past the restore time budget are skipped and stay reopenable", async t => {
  const { base, hostDir, defer } = makeBase(t, "adept-fun03-budget-");
  const rootA = path.join(base, "alpha");
  const first = await startHost(hostDir);
  defer(() => first.stop());
  const a = await first.client.request("host.projects.open", { root: rootA });
  await first.stop();

  const server = new HostServer(hostDir);
  const report = server.restoreProjects({ budgetMs: 0 });
  await server.listen();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  defer(async () => {
    client.close();
    await server.close();
  });
  assert.deepEqual(
    report.skipped.map(s => [s.projectId, s.code]),
    [[a.projectId, "RESOURCE_LIMIT_EXCEEDED"]],
  );
  const l = await list(client);
  assert.deepEqual(l.projects, []);
  assert.equal(recentOf(l, rootA)?.available, true);
  const reopened = await client.request("host.projects.open", {
    root: rootA,
    mustExist: true,
    expectedProjectId: a.projectId,
  });
  assert.equal(reopened.projectId, a.projectId);
});

test("FUN-03: a corrupt projects.json does not stop the host and is kept as projects.json.invalid-*", async t => {
  const { base, hostDir, defer } = makeBase(t, "adept-fun03-corrupt-");
  const rootA = path.join(base, "alpha");
  fs.mkdirSync(hostDir, { recursive: true });
  fs.writeFileSync(path.join(hostDir, "projects.json"), "{ not json !!");

  const host = await startHost(hostDir);
  defer(() => host.stop());
  assert.deepEqual(host.report.skipped, []);
  const kept = fs.readdirSync(hostDir).filter(f => f.startsWith("projects.json.invalid-"));
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(path.join(hostDir, kept[0]), "utf8"), "{ not json !!");

  let l = await list(host.client);
  assert.deepEqual(l.projects, []);
  assert.deepEqual(l.recent, []);
  assert.match(l.registryError ?? "", /invalid/i);

  // A schema-valid JSON with a bad entry is rejected the same way.
  await host.stop();
  fs.writeFileSync(
    path.join(hostDir, "projects.json"),
    JSON.stringify({ schema: 1, open: [{ root: rootA, projectId: "not-a-uuid", openedAt: "x" }], recent: [] }),
  );
  const again = await startHost(hostDir);
  defer(() => again.stop());
  assert.equal(fs.existsSync(rootA), false);
  assert.equal(fs.readdirSync(hostDir).filter(f => f.startsWith("projects.json.invalid-")).length, 2);
  l = await list(again.client);
  assert.ok(l.registryError);

  // The host keeps working and writes a fresh, valid registry.
  await again.client.request("host.projects.open", { root: rootA });
  const fresh = JSON.parse(fs.readFileSync(path.join(hostDir, "projects.json"), "utf8"));
  assert.equal(fresh.open.length, 1);
});

test("FUN-03: host.projects.open mustExist fails with PROJECT_NOT_FOUND and creates nothing", async t => {
  const { base, hostDir, defer } = makeBase(t, "adept-fun03-mustexist-");
  const host = await startHost(hostDir);
  defer(() => host.stop());

  const missing = path.join(base, "missing", "deeper");
  await assert.rejects(
    host.client.request("host.projects.open", { root: missing, mustExist: true }),
    (e: any) => e?.failure?.code === "PROJECT_NOT_FOUND",
  );
  assert.equal(fs.existsSync(path.join(base, "missing")), false);

  const plain = path.join(base, "plain-folder");
  fs.mkdirSync(plain);
  await assert.rejects(
    host.client.request("host.projects.open", { root: plain, mustExist: true }),
    (e: any) => e?.failure?.code === "PROJECT_NOT_FOUND",
  );
  assert.equal(fs.existsSync(path.join(plain, ".adept")), false);

  // Without mustExist the behaviour is unchanged: the folder and project are created.
  const created = await host.client.request("host.projects.open", { root: missing });
  assert.ok(created.projectId);
  assert.ok(fs.existsSync(path.join(missing, ".adept", "project.json")));
});

test("FUN-03: recent is MRU, capped at 20 and deduplicated by root (case-insensitive on Windows)", async t => {
  const { base, hostDir, defer } = makeBase(t, "adept-fun03-mru-");
  const host = await startHost(hostDir);
  defer(() => host.stop());

  const ids: string[] = [];
  for (let i = 0; i < 25; i++) {
    const root = path.join(base, `proj-${String(i).padStart(2, "0")}`);
    const opened = await host.client.request("host.projects.open", { root });
    ids.push(opened.projectId);
    await host.client.request("host.projects.close", { projectId: opened.projectId });
  }
  let l = await list(host.client);
  assert.equal(l.recent.length, 20);
  assert.deepEqual(
    l.recent.map(r => r.projectId),
    ids.slice(5).reverse(),
  );

  // Reopen an older project under different path casing: it moves to the top, no duplicate.
  const target = path.join(base, "proj-10");
  const variant = process.platform === "win32" ? target.toUpperCase() : target;
  const reopened = await host.client.request("host.projects.open", { root: variant });
  assert.equal(reopened.projectId, ids[10]);
  l = await list(host.client);
  assert.equal(l.recent.length, 20);
  assert.equal(l.recent[0].projectId, ids[10]);
  assert.equal(l.recent.filter(r => r.projectId === ids[10]).length, 1);
});

test("FUN-03: ProjectRegistryStore caps open at 32 and recent at 20 and dedups by root and projectId", t => {
  const { base, hostDir, defer } = makeBase(t, "adept-fun03-store-");
  let tick = 0;
  const store = new ProjectRegistryStore(hostDir, () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString());
  const entries = Array.from({ length: 40 }, (_, i) => ({ root: path.join(base, `p${i}`), projectId: randomUUID() }));
  for (const e of entries) store.recordOpen(e.root, e.projectId);
  assert.equal(store.openEntries().length, 32);
  assert.deepEqual(
    store.openEntries().map(e => e.projectId),
    entries.slice(8).map(e => e.projectId),
  );
  assert.equal(store.recentEntries().length, 20);
  assert.equal(store.recentEntries()[0].projectId, entries[39].projectId);

  // Same projectId under a new root replaces the old entry (a moved project).
  const moved = path.join(base, "moved");
  store.recordOpen(moved, entries[39].projectId);
  assert.equal(store.recentEntries().filter(e => e.projectId === entries[39].projectId).length, 1);
  assert.equal(store.recentEntries()[0].root, moved);

  // Different casing of the same root is one entry on Windows only.
  const cased = path.join(base, "CaseRoot");
  store.recordOpen(cased, randomUUID());
  store.recordOpen(cased.toLowerCase(), randomUUID());
  const matches = store.recentEntries().filter(e => e.root.toLowerCase() === cased.toLowerCase());
  assert.equal(matches.length, process.platform === "win32" ? 1 : 2);

  // recordClose keeps the entry in recent with closedAt and drops it from open.
  store.recordClose(moved, entries[39].projectId);
  assert.equal(
    store.openEntries().some(e => e.projectId === entries[39].projectId),
    false,
  );
  assert.ok(store.recentEntries().find(e => e.projectId === entries[39].projectId)?.closedAt);

  // The file on disk round-trips.
  const reloaded = new ProjectRegistryStore(hostDir);
  assert.equal(reloaded.error, null);
  assert.deepEqual(reloaded.recentEntries(), store.recentEntries());
  assert.deepEqual(reloaded.openEntries(), store.openEntries());
});

test("FUN-03: opening and closing projects leaves host-config.json and its revision unchanged", async t => {
  const { base, hostDir, defer } = makeBase(t, "adept-fun03-config-");
  const host = await startHost(hostDir);
  defer(() => host.stop());

  const updated = await host.client.request("host.config.update", { patch: { languages: { ui: "ru" } } });
  const configPath = path.join(hostDir, "host-config.json");
  const before = fs.readFileSync(configPath, "utf8");
  for (const name of ["one", "two", "three"]) {
    const opened = await host.client.request("host.projects.open", { root: path.join(base, name) });
    await host.client.request("host.projects.close", { projectId: opened.projectId });
  }
  await host.client.request("host.projects.open", { root: path.join(base, "four") });
  assert.equal(fs.readFileSync(configPath, "utf8"), before);
  const cfg = await host.client.request("host.config.get");
  assert.equal(cfg.meta.revision, updated.meta.revision);
  assert.equal(cfg.meta.schemaVersion, 1);
  assert.equal(cfg.defaultPermissionMode, "supervised");
  assert.equal("projects" in cfg, false);
});

test("FUN-03: a restored oscillator sample keeps its event sequence (no workflow rerun)", async t => {
  const { base, hostDir, defer } = makeBase(t, "adept-fun03-sample-");

  const first = await startHost(hostDir);
  defer(() => first.stop());
  const sample = await first.client.request("host.sample.open", { kind: "oscillator" });
  const sequence = (await first.client.request("project.inspect", {}, { projectId: sample.projectId })).sequence;
  assert.ok(sequence > 0);
  await first.stop();

  const second = await startHost(hostDir);
  defer(() => second.stop());
  assert.deepEqual(second.report.skipped, []);
  const l = await list(second.client);
  const restored = l.projects.find(p => p.projectId === sample.projectId);
  assert.ok(restored, "the sample is open again");
  assert.equal(restored.sequence, sequence);
  assert.equal(recentOf(l, sample.root)?.sampleKind, "oscillator");
  // Reopening the sample through host.sample.open does not rerun it either.
  const again = await second.client.request("host.sample.open", { kind: "oscillator" });
  assert.equal(again.projectId, sample.projectId);
  assert.equal(again.sequence, sequence);
});

test("FUN-03: adept restore into a root the host has open fails with PROJECT_LOCKED and a hint", async t => {
  const { base, hostDir, defer } = makeBase(t, "adept-fun03-cli-");
  const source = path.join(base, "source");
  const archive = path.join(base, "source.json");
  const src = new Project(source);
  src.archive(archive);
  src.close();

  const host = await startHost(hostDir);
  defer(() => host.stop());
  const target = path.join(base, "target");
  await host.client.request("host.projects.open", { root: target });

  const run = spawnSync(process.execPath, [path.join(repoRoot, "src", "cli.ts"), "restore", target, archive], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, ADEPT_HOST_DIR: hostDir },
    timeout: 60_000,
  });
  assert.equal(run.status, 1, run.stderr);
  const failure = JSON.parse(run.stderr.trim().split("\n").pop()!);
  assert.equal(failure.code, "PROJECT_LOCKED");
  assert.match(failure.message, /new destination/);
  assert.match(failure.message, /adept host-close/);
  assert.match(failure.message, /adept host-shutdown/);
});

/** Asks the daemon in hostDir to stop and waits until its process has exited. */
async function shutdownDaemon(hostDir: string) {
  let pid = 0;
  try {
    pid = JSON.parse(fs.readFileSync(path.join(hostDir, "ws.json"), "utf8")).pid;
    const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
    try {
      await client.request("host.shutdown");
    } finally {
      client.close();
    }
  } catch {
    // The daemon is already gone.
  }
  const deadline = Date.now() + 20_000;
  while (pid && Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await wait(50);
  }
}

test("FUN-03: the real daemon restores projects after host.shutdown (ensureHost wiring)", async t => {
  const { base, hostDir, defer } = makeBase(t, "adept-fun03-daemon-");
  const rootA = path.join(base, "alpha");

  await ensureHost(hostDir);
  defer(() => shutdownDaemon(hostDir));
  let { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  const opened = await client.request("host.projects.open", { root: rootA });
  client.close();
  await shutdownDaemon(hostDir);

  await ensureHost(hostDir);
  ({ client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" }));
  defer(() => client.close());
  const l = await list(client);
  assert.deepEqual(
    l.projects.map(p => p.projectId),
    [opened.projectId],
  );
  assert.ok(l.restore.at);
  assert.deepEqual(l.restore.skipped, []);
});
