// @story US-122, US-127
// The ID of a session is the name of its wire log, and a client may choose it: no ID may lead out of the folder of the
// wire logs, on any OS, for writing or for reading.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { HostClient } from "../apps/server/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";
import { defaultHostConfig, type HarnessProfile, type ServiceError } from "../packages/contracts/src/index.ts";
import {
  BUILTIN_HARNESS_PROFILES,
  HarnessManager,
  InMemoryKeychainBackend,
  type ProfileStore,
} from "../packages/harness/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { rpcHost, seedTurn } from "./rpc-fixture.ts";

const OUTSIDE = "../../../../outside";
const REFUSED: [why: string, id: unknown][] = [
  ["leads outside", OUTSIDE],
  ["leads outside on Windows", OUTSIDE.replaceAll("/", "\\")],
  ["a path of Linux", "/tmp/s1"],
  ["a path of Windows", "C:\\s1"],
  ["a drive", "C:s1"],
  ["a folder", "a/b"],
  ["a stream of another file", "s1:x"],
  ["dots only", ".."],
  ["one dot", "."],
  ["a hidden file", ".s1"],
  ["a dot at the end", "s1."],
  ["two dots", "a..b"],
  ["a space at the end", "s1 "],
  ["a space", "a b"],
  ["a line break at the end", "s1\n"],
  ["a zero byte", "s1\0"],
  ["a short name of Windows", "SESSIO~1"],
  ["another alphabet", "сессия"],
  ["a letter that lower case turns into k", "\u212A1"],
  ["too long", "a".repeat(129)],
  ...["con", "PRN", "aux", "Nul", "COM1", "lpt9", "nul.txt", "CON.a.b"].map((id): [string, string] => ["a device", id]),
  ["a number", 5],
  ["zero", 0],
  ["not a number", NaN],
  ["false", false],
  ["true", true],
  ["a list", ["s1"]],
  ["an object", { toString: () => "s1" }],
];

/** A project with a manager, whose agent leaves the file `started` when it runs. */
function setup(t: TestContext) {
  // The real path: only the links that a test makes count.
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adept-session-id-")));
  const started = path.join(base, "started");
  const script = path.join(base, "agent.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(started)}, "");
process.argv.includes("--version") ? console.log("1.0") : await import(${JSON.stringify(pathToFileURL(MOCK_ACP_SCRIPT).href)});
`,
  );
  const profile: HarnessProfile = {
    ...BUILTIN_HARNESS_PROFILES.find(p => p.id === "codex")!,
    id: "acp:mock",
    transport: "acp",
    executable: process.execPath,
    arguments: [script],
    envRefs: [],
  };
  const store = { get: (id: string) => (id === profile.id ? profile : undefined), list: () => [profile] };
  const projects: Project[] = [];
  const openProject = (root: string) => {
    const project = new Project(root);
    projects.push(project);
    return project;
  };
  const project = openProject(path.join(base, "proj"));
  const managers: HarnessManager[] = [];
  /** A second call stands for a restart of the host: no session is live. */
  const open = () => {
    const manager = new HarnessManager(
      project,
      store as unknown as ProfileStore,
      { homeDir: base },
      { getPolicy: defaultHostConfig },
    );
    managers.push(manager);
    return manager;
  };
  t.after(async () => {
    for (const manager of managers) await manager.closeAll();
    for (const project of projects) project.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const wireDir = path.join(project.dir, "streams", "harness");
  const files = () => fs.readdirSync(base, { recursive: true }).map(String).sort();
  return { base, project, manager: open(), open, openProject, wireDir, started, files };
}

const start = (manager: HarnessManager, sessionId?: unknown) =>
  manager.startSession({
    profileId: "acp:mock",
    allowUnverifiedAuth: true,
    ...(sessionId === undefined ? {} : { sessionId: sessionId as string }),
  });
const failsWith = (code: string, message: RegExp) => (err: ServiceError) =>
  err.failure?.code === code && message.test(err.message);
const invalid = failsWith("INVALID_REQUEST", /^Invalid sessionId/);
const record = (sessionId: string, seq: number) =>
  JSON.stringify({ seq, ts: "2026-12-26T00:00:00.000Z", sessionId, turnId: null, direction: "in", packet: {} }) + "\n";
const recordStart = (project: Project, sessionId: string) =>
  project.commit({
    requestId: `session/${sessionId}/start`,
    type: "SessionStarted",
    data: { sessionId, profileId: "acp:mock", permissionMode: "supervised" },
  });

test("a session ID that is not a plain name is refused before anything is written or started", async t => {
  const { base, project, manager, files, started } = setup(t);
  // What such an ID leads to is there, so that a read would find it.
  fs.writeFileSync(path.join(base, "outside.ndjson"), record(OUTSIDE, 1));
  const before = files();
  const events = project.events.length;
  for (const [why, id] of REFUSED) {
    const label = `${why}: ${JSON.stringify(id)}`;
    await assert.rejects(start(manager, id), invalid, label);
    assert.throws(() => manager.readWire(id as string), invalid, label);
  }
  // Without an ID a start gets a new one, and there is nothing to read.
  assert.throws(() => manager.readWire(""), invalid);
  assert.deepEqual(files(), before);
  assert.equal(project.events.length, events);
  assert.equal(manager.listSessions().length, 0);
  assert.equal(fs.existsSync(started), false, "no agent was started, nor asked for its version");
});

test("a plain session ID works as before, and so does none", async t => {
  const { manager, wireDir } = setup(t);
  for (const id of ["s1", "-", "_", "console", "com10", "x-nul", randomUUID()]) {
    assert.deepEqual(manager.readWire(id), [], id);
  }
  for (const id of ["a.b-c_d.1", "a".repeat(128)]) {
    const { sessionId } = await start(manager, id);
    assert.equal(sessionId, id);
    assert.ok(manager.readWire(id).length > 0, id);
    assert.ok(fs.existsSync(path.join(wireDir, `${id}.ndjson`)), id);
    await manager.closeSession(id);
  }
  for (const none of ["", null, undefined]) {
    const { sessionId } = await start(manager, none);
    assert.match(sessionId, /^[0-9a-f-]{36}$/);
    assert.ok(manager.readWire(sessionId).length > 0);
    await manager.closeSession(sessionId);
  }
});

test("two sessions whose IDs differ only in case would share a wire log on Windows and macOS", async t => {
  const { project, manager, open, files } = setup(t);
  const onlyInCase = failsWith("INVALID_REQUEST", /only in case/);
  await start(manager, "Run-1");
  const before = files();
  await assert.rejects(start(manager, "run-1"), onlyInCase);
  await manager.closeAll();
  const next = open();
  await assert.rejects(start(next, "RUN-1"), onlyInCase, "the journal still has the first one");
  assert.deepEqual(files(), before);
  assert.equal((await start(next, "Run-1")).sessionId, "Run-1", "the same session can be started again");

  const both = await Promise.allSettled([start(next, "two"), start(next, "TWO")]);
  assert.deepEqual(both.map(r => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(project.sessions.size, 2);
});

test("a wire log that two old sessions share gives each only its own records", t => {
  const { manager, wireDir } = setup(t);
  fs.mkdirSync(wireDir, { recursive: true });
  const log = record("S1", 1) + record("s1", 1) + record("S1", 2);
  for (const name of ["s1", "S1"]) fs.writeFileSync(path.join(wireDir, `${name}.ndjson`), log);
  const seqs = (id: string) => manager.readWire(id).map(r => [r.sessionId, r.seq]);
  assert.deepEqual(seqs("s1"), [["s1", 1]]);
  assert.deepEqual(seqs("S1"), [
    ["S1", 1],
    ["S1", 2],
  ]);
});

test("a link in the place of the wire log or of its folder is not followed", async t => {
  const outside = failsWith("CORRUPT_STORE", /outside the project/);
  const link = (target: string, place: string) => fs.symlinkSync(target, place, "junction");
  for (const linked of ["file", "missing file", "folder", "parent"] as const) {
    await t.test(linked, async t => {
      const { base, project, manager, wireDir, started } = setup(t);
      const target = path.join(base, "target");
      fs.mkdirSync(path.join(target, "harness"), { recursive: true });
      const leaked = path.join(target, linked === "parent" ? "harness" : "", "s1.ndjson");
      if (linked === "folder" || linked === "parent") {
        const place = linked === "folder" ? wireDir : path.dirname(wireDir);
        fs.rmSync(place, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(place), { recursive: true });
        link(target, place);
        fs.writeFileSync(leaked, record("s1", 1));
        await assert.rejects(start(manager), outside, "a new ID does not help");
      } else {
        // Windows lets not everybody link a file, but a junction to a folder. It is a link just the same.
        if (linked === "file" && process.platform !== "win32") fs.writeFileSync(leaked, record("s1", 1));
        else if (linked === "file") fs.mkdirSync(leaked);
        fs.mkdirSync(wireDir, { recursive: true });
        link(leaked, path.join(wireDir, "s1.ndjson"));
      }
      const before = fs.readdirSync(target, { recursive: true });
      const events = project.events.length;
      await assert.rejects(start(manager, "s1"), outside);
      assert.throws(() => manager.readWire("s1"), outside);
      assert.deepEqual(fs.readdirSync(target, { recursive: true }), before);
      assert.equal(project.events.length, events);
      assert.equal(fs.existsSync(started), false);
    });
  }
});

test("a project whose folder for streams is a link opens, and nothing is made behind the link", async t => {
  const outside = failsWith("CORRUPT_STORE", /outside the project/);
  const { base, project, open, wireDir } = setup(t);
  const streams = path.dirname(wireDir);
  const target = path.join(base, "target");
  for (const there of [true, false]) {
    fs.rmSync(streams, { recursive: true, force: true });
    if (there) fs.mkdirSync(target);
    else fs.rmSync(target, { recursive: true });
    fs.symlinkSync(target, streams, "junction");
    const manager = open();
    assert.deepEqual(manager.listSessions(), []);
    await assert.rejects(start(manager), outside);
    assert.throws(() => manager.readWire("s1"), outside);
    assert.deepEqual(fs.existsSync(target) ? fs.readdirSync(target) : null, there ? [] : null);
  }
  // Without the link the first session makes the folder.
  fs.rmSync(streams);
  const manager = open();
  assert.equal(fs.existsSync(streams), false);
  const { sessionId } = await start(manager);
  assert.deepEqual(fs.readdirSync(wireDir), [`${sessionId}.ndjson`]);
  assert.ok(manager.readWire(sessionId).length > 0);
  assert.equal(project.sessions.size, 1);
});

test("a project behind a link is no link in the project", async t => {
  const { base, openProject } = setup(t);
  fs.mkdirSync(path.join(base, "real"));
  fs.symlinkSync(path.join(base, "real"), path.join(base, "link"), "junction");
  const manager = new HarnessManager(openProject(path.join(base, "link", "proj")), {
    get: () => undefined,
  } as unknown as ProfileStore);
  assert.deepEqual(manager.readWire("s1"), []);
});

test("a journal of an older build with such an ID still opens; its session is listed, but its log is not read", async t => {
  const { base, project, openProject } = setup(t);
  for (const id of [OUTSIDE, "s1.", "s1"]) recordStart(project, id);
  fs.writeFileSync(path.join(base, "outside.ndjson"), record(OUTSIDE, 1));
  project.close();

  const manager = new HarnessManager(openProject(project.root), { get: () => undefined } as unknown as ProfileStore);
  assert.deepEqual(
    manager.listSessions().map(s => [s.sessionId, s.live]),
    [OUTSIDE, "s1.", "s1"].map(id => [id, false]),
  );
  assert.throws(() => manager.readWire(OUTSIDE), invalid);
  assert.deepEqual(manager.readWire("s1"), []);
});

test("harness.session.start and harness.wire.read refuse such an ID over IPC and WebSocket", async t => {
  const host = await rpcHost(t, seedTurn, {}, { keychain: new InMemoryKeychainBackend() });
  const { projectId, base, root, journal } = host;
  const outside = path.resolve(root, ".adept", "streams", "harness", `${OUTSIDE}.ndjson`);
  fs.writeFileSync(outside, record(OUTSIDE, 1));
  const kept = fs.readFileSync(outside, "utf8");
  const events = journal().length;
  for (const transport of ["ipc", "ws"] as const) {
    const { client } = await HostClient.connect({ hostDir: path.join(base, "host"), transport });
    t.after(() => client.close());
    const call = (method: string, params: Record<string, unknown>) =>
      client.requestByName<RpcResult>(method, params, { projectId });
    const profile = { id: "acp:mock", name: "Mock", executable: process.execPath, arguments: [MOCK_ACP_SCRIPT] };
    await call("harness.profile.register", { profile: { ...profile, envRefs: [] } });
    for (const sessionId of [OUTSIDE, "s1:x"]) {
      const params = { sessionId, profileId: profile.id, allowUnverifiedAuth: true };
      await assert.rejects(call("harness.session.start", params), invalid, `${sessionId} over ${transport}`);
    }
    for (const sessionId of [OUTSIDE, "s1:x", ""]) {
      await assert.rejects(call("harness.wire.read", { sessionId }), invalid, `${sessionId} over ${transport}`);
    }
    assert.deepEqual(await call("harness.wire.read", { sessionId: "s1" }), { records: [] });
  }
  assert.equal(fs.readFileSync(outside, "utf8"), kept);
  assert.equal(journal().length, events);
});
