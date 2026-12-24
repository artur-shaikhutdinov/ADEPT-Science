// A journal from a newer build is not damaged: the error asks for an update, and the project stays as it was.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { digest, type ServiceError } from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { appendRecord, SEGMENT } from "./journal-record.ts";

type TestContext = { after: (fn: () => unknown) => void };
type Line = Record<string, unknown>;

function tempDir(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-too-new-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 }));
  return base;
}

const seed = (project: Project) =>
  project.commit({
    requestId: "s1",
    type: "SessionStarted",
    data: { sessionId: "s1", profileId: "acp:mock", permissionMode: "supervised" },
  });

/** A project with one event. */
function makeProject(root: string) {
  const project = new Project(root);
  seed(project);
  project.close();
  return project.projectId;
}

/** Every file of the project with its digest, without the lock file. */
function contents(root: string) {
  const dir = path.join(root, ".adept");
  return Object.fromEntries(
    fs
      .readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter(name => name !== "writer.sqlite" && fs.statSync(path.join(dir, name)).isFile())
      .sort()
      .map(name => [name, digest(fs.readFileSync(path.join(dir, name)))]),
  );
}

function openError(root: string): ServiceError {
  try {
    new Project(root).close();
  } catch (error) {
    return error as ServiceError;
  }
  assert.fail("The project opened");
}

const NEWER: Array<[string, Line, RegExp]> = [
  [
    "an unknown event type",
    { type: "FromTheFuture", data: { a: 1 } },
    /seg-000001\.ndjson:2: unknown event type FromT/,
  ],
  ["a newer event schema", { schema: 3 }, /seg-000001\.ndjson:2: event schema 3/],
];

for (const [what, change, found] of NEWER) {
  test(`${what} asks for an update and changes nothing`, t => {
    const root = path.join(tempDir(t), "proj");
    makeProject(root);
    appendRecord(root, change);
    const check = (caches: string) => {
      const before = contents(root);
      const error = openError(root);
      assert.equal(error.failure?.code, "PROJECT_TOO_NEW", caches);
      assert.match(error.message, found);
      assert.match(error.message, /newer version of ADEPT Science.*Update ADEPT Science/);
      assert.doesNotMatch(error.message, /corrupt|damage|Cannot replay/i);
      assert.deepEqual(contents(root), before, caches);
    };
    check("snapshot and index");
    fs.rmSync(path.join(root, ".adept", "snapshot-head.json"));
    check("index only");
    fs.rmSync(path.join(root, ".adept", "index.sqlite"));
    check("journal only");
  });
}

test("a newer project identity asks for an update too", t => {
  const root = path.join(tempDir(t), "proj");
  const projectId = makeProject(root);
  const identity = path.join(root, ".adept", "project.json");
  fs.writeFileSync(identity, JSON.stringify({ schema: 3, projectId }));
  const before = contents(root);
  assert.equal(openError(root).failure?.code, "PROJECT_TOO_NEW");
  assert.deepEqual(contents(root), before);
  fs.writeFileSync(identity, JSON.stringify({ schema: 1, projectId }));
  assert.match(openError(root).message, /Invalid project identity/);
});

test("real damage is still reported as damage, also in a record that looks newer", t => {
  const base = tempDir(t);
  const damaged = (name: string, damage: (root: string) => void, message: RegExp) => {
    const root = path.join(base, name);
    makeProject(root);
    damage(root);
    const error = openError(root);
    assert.notEqual(error.failure?.code, "PROJECT_TOO_NEW", name);
    assert.match(error.message, message, name);
  };
  const cannot = (reason: string) => new RegExp("Cannot replay events/seg-000001\\.ndjson:2: .*" + reason);
  damaged("checksum", root => appendRecord(root, {}, false), cannot("checksum"));
  damaged("checksum-type", root => appendRecord(root, { type: "FromTheFuture" }, false), cannot("checksum"));
  damaged("checksum-schema", root => appendRecord(root, { schema: 3 }, false), cannot("checksum"));
  damaged("project", root => appendRecord(root, { schema: 3, projectId: "other" }), cannot("identity"));
  damaged("sequence", root => appendRecord(root, { type: "FromTheFuture", seq: 7 }), cannot("sequence"));
  damaged("schema", root => appendRecord(root, { schema: 1 }), cannot("Unsupported event schema"));
  damaged("json", root => fs.appendFileSync(path.join(root, SEGMENT), "{broken\n"), cannot("corrupt JSON"));
  damaged("torn", root => fs.appendFileSync(path.join(root, SEGMENT), "{"), /torn trailing/);
});

test("an archive from a newer version is not restored", t => {
  const base = tempDir(t);
  const archive = path.join(base, "archive.json");
  const root = path.join(base, "proj");
  makeProject(root);
  appendRecord(root, { type: "FromTheFuture" });
  const events = fs.readFileSync(path.join(root, SEGMENT), "utf8").trim().split("\n");
  const { projectId } = JSON.parse(events[0]) as Line;
  fs.writeFileSync(
    archive,
    JSON.stringify({ schema: 2, projectId, events: events.map(e => JSON.parse(e)), objects: {} }),
  );
  const target = path.join(base, "restored");
  assert.throws(
    () => Project.restore(archive, target),
    (error: ServiceError) => error.failure?.code === "PROJECT_TOO_NEW",
  );
  assert.equal(fs.existsSync(target), false);
});

test("the host and the CLI pass the error on, and the project stays in recents", async t => {
  const base = tempDir(t);
  const hostDir = path.join(base, "host");
  const root = path.join(base, "proj");
  const connect = async () => {
    const server = new HostServer(hostDir);
    const report = server.restoreProjects();
    await server.listen();
    const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
    const stop = async () => {
      client.close();
      await server.close();
    };
    return { client, report, stop };
  };
  const first = await connect();
  const { projectId } = await first.client.request("host.projects.open", { root });
  await first.stop();
  // One event of this build, then one of a newer build.
  const project = new Project(root);
  seed(project);
  project.close();
  appendRecord(root, { type: "FromTheFuture" });

  const { client, report, stop } = await connect();
  try {
    assert.deepEqual(
      report.skipped.map(s => [s.projectId, s.code]),
      [[projectId, "PROJECT_TOO_NEW"]],
    );
    await assert.rejects(
      client.request("host.projects.open", { root, mustExist: true, expectedProjectId: projectId }),
      (error: ServiceError) => error.failure?.code === "PROJECT_TOO_NEW" && /Update ADEPT/.test(error.message),
    );
    const { recent } = await client.request("host.projects.list", {});
    assert.equal(recent.find(r => r.projectId === projectId)?.available, true);

    const cli = promisify(execFile)(process.execPath, [path.resolve("src/cli.ts"), "inspect", root], {
      env: { ...process.env, ADEPT_HOST_DIR: hostDir },
    });
    await assert.rejects(cli, (error: { code: number; stderr: string }) => {
      const failure = JSON.parse(error.stderr) as { code: string; message: string };
      assert.equal(failure.code, "PROJECT_TOO_NEW");
      assert.match(failure.message, /Update ADEPT Science/);
      return error.code === 1;
    });
  } finally {
    await stop();
  }
});
