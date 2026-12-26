// @story US-127
// A project with a link in `.adept` is not opened: the link could lead what the host reads and writes out of the project.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { digest, failureOf, type Failure, type HostRecentProject } from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { watchFs } from "./fs-watch.ts";

const windows = process.platform === "win32";
const HASH = digest(Buffer.from("x"));

function setup(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-links-"));
  const ends: (() => unknown)[] = [];
  t.after(async () => {
    for (const end of ends.reverse()) await end();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  return {
    base,
    /** A closed project with one event and one object. */
    make(name = "proj") {
      const root = path.join(base, name);
      const project = new Project(root);
      project.put(Buffer.from("x"));
      project.commit({
        requestId: "s1",
        type: "SessionStarted",
        data: { sessionId: "s1", profileId: "acp:mock", permissionMode: "supervised" },
      });
      project.close();
      return { root, projectId: project.projectId, dir: project.dir };
    },
    host(name = "host") {
      const host = new HostServer(path.join(base, name));
      ends.push(() => host.close());
      return host;
    },
    atEnd: (end: () => unknown) => void ends.push(end),
  };
}

/** Moves what is there out of the project, and leaves a link to it. On Windows a junction, which every user can make. */
function replaceByLink(place: string, target: string) {
  fs.mkdirSync(path.dirname(place), { recursive: true });
  if (fs.existsSync(place) && fs.statSync(place).isDirectory()) fs.renameSync(place, target);
  else {
    fs.rmSync(place, { force: true });
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "thesis.txt"), "years of work");
  }
  fs.symlinkSync(target, place, "junction");
}

/** Every entry below a folder, with the digest of a file and the target of a link. */
function contents(dir: string): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (folder: string, name: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const place = path.join(folder, entry.name);
      const inside = name + entry.name;
      if (entry.isSymbolicLink()) found[inside] = "-> " + fs.readlinkSync(place);
      else if (entry.isFile()) found[inside] = digest(fs.readFileSync(place));
      else {
        found[inside] = "folder";
        walk(place, inside + "/");
      }
    }
  };
  walk(dir, "");
  return found;
}

function failure(open: () => unknown): Failure {
  try {
    open();
  } catch (error) {
    return failureOf(error);
  }
  assert.fail("The project opened");
}

// Folders and files that the host uses, and one that it does not know.
const PLACES = [
  "",
  "events",
  "events/seg-000001.ndjson",
  "objects",
  "objects/sha256",
  "objects/sha256/" + HASH.slice(0, 2),
  `objects/sha256/${HASH.slice(0, 2)}/${HASH}`,
  "streams",
  "streams/harness",
  "load",
  "load/latest.json",
  "runtime",
  "runtime/attempts",
  "runtime/attempts/R1",
  "runtime/attempts/R1/state.json",
  "runtime/rerun",
  "runtime/rerun/run-1/in",
  "indexes",
  "drafts",
  "project.json",
  "writer.sqlite",
  "index.sqlite",
  "snapshot-head.json",
  "threads.json",
  "PLAYBOOK.md",
  "somebody/else/s",
];

test("a link at any place of `.adept` is refused by name, before anything is read or written through it", async t => {
  for (const place of PLACES) {
    await t.test(place || ".adept itself", t => {
      const { base, make } = setup(t);
      const { root, dir, projectId } = make();
      const outside = path.join(base, "outside");
      const link = path.join(dir, place);
      replaceByLink(link, outside);
      const before = contents(base);

      const { calls, stop } = watchFs(t, file => {
        const full = path.resolve(file);
        return full === outside || full.startsWith(outside + path.sep) || full.startsWith(link + path.sep);
      });
      const { code, details, message } = failure(() => new Project(root));
      const expected = failure(() => new Project(root, undefined, undefined, { expectedProjectId: projectId }));
      stop();
      assert.equal(expected.code, code);
      assert.equal(code, "PROJECT_HAS_LINK");
      assert.deepEqual(details, { link: path.posix.join(".adept", place) });
      assert.ok(message.includes(link), message);
      assert.deepEqual(calls, []);
      assert.deepEqual(contents(base), before);
    });
  }
});

test("a link that leads nowhere is refused too, and a missing or damaged `.adept` is reported as before", t => {
  const { base, make } = setup(t);
  const { root, dir } = make();
  fs.symlinkSync(path.join(base, "none"), path.join(dir, "streams"), "junction");
  assert.equal(failure(() => new Project(root)).code, "PROJECT_HAS_LINK");
  assert.ok(!fs.existsSync(path.join(base, "none")));

  const none = path.join(base, "nothing-here");
  assert.equal(
    failure(() => new Project(none, undefined, undefined, { expectedProjectId: "x" })).code,
    "PROJECT_NOT_FOUND",
  );
  assert.ok(!fs.existsSync(none));
  const file = path.join(base, "a-file");
  fs.mkdirSync(file);
  fs.writeFileSync(path.join(file, ".adept"), "");
  assert.match(failure(() => new Project(file)).message, /EEXIST|ENOTDIR/);
});

test(
  "a junction to a volume without its drive letter is a link too",
  { skip: !windows && "only Windows has junctions" },
  t => {
    const { base, make } = setup(t);
    const { root, dir } = make();
    const volume = spawnSync("mountvol", [base.slice(0, 3), "/L"], { encoding: "utf8" }).stdout.trim();
    assert.match(volume, /^\\\\\?\\Volume\{[-0-9a-f]+\}\\$/i);
    const outside = path.join(base, "outside");
    fs.mkdirSync(outside);
    const link = path.join(dir, "streams");
    fs.symlinkSync(volume + outside.slice(3), link, "junction");
    fs.writeFileSync(path.join(outside, "here"), "");
    assert.ok(fs.existsSync(path.join(link, "here")), "the junction works");
    assert.equal(fs.lstatSync(link).isSymbolicLink(), false, "and Node does not call it a link");
    assert.deepEqual(failure(() => new Project(root)).details, { link: ".adept/streams" });
  },
);

test("what stays in its place is no link, also if the folder listing calls it so, as with OneDrive", t => {
  const { make } = setup(t);
  const { root, dir, projectId } = make();
  const { readdirSync } = fs;
  const marked: string[] = [];
  const mocked = t.mock.method(fs, "readdirSync", ((folder: string, options: object) => {
    const entries = readdirSync(folder, options as { withFileTypes: true });
    if (folder.startsWith(dir) && options && "withFileTypes" in options) {
      for (const entry of entries) {
        marked.push(entry.name);
        entry.isSymbolicLink = () => true;
        entry.isDirectory = () => false;
        entry.isFile = () => false;
      }
    }
    return entries;
  }) as never);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  const project = new Project(root);
  project.close();
  assert.equal(project.projectId, projectId);
  assert.ok(marked.includes(HASH), "the folders were entered: " + marked.join());
});

test("links above the project and next to `.adept` stay allowed, and so do those that a script has left", async t => {
  const { base, make, host } = setup(t);
  const { root, projectId, dir } = make("disk/proj");
  const elsewhere = path.join(base, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(root, "data"), "junction");
  for (const folder of ["runtime/attempts/R1/out", "runtime/attempts/R1/tmp", "runtime/rerun/run-1/out/deep"]) {
    fs.mkdirSync(path.join(dir, folder), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(dir, folder, "latest"), "junction");
  }
  // The project folder itself, and a folder above it.
  fs.symlinkSync(root, path.join(base, "linked-proj"), "junction");
  fs.symlinkSync(path.join(base, "disk"), path.join(base, "linked-disk"), "junction");
  const server = host();
  for (const way of [root, path.join(base, "linked-proj"), path.join(base, "linked-disk", "proj")]) {
    assert.equal(server.openProject(way).projectId, projectId, way);
    await server.closeProject(projectId);
  }
});

test("the host refuses it on every way to open, tells the reason, and opens it once the link is gone", async t => {
  const { base, make, host, atEnd } = setup(t);
  const { root, dir, projectId } = make();
  const first = host();
  first.openProject(root);
  await first.close();

  const link = path.join(dir, "events");
  const outside = path.join(base, "outside");
  replaceByLink(link, outside);
  const state = () => [contents(root), contents(outside)];
  const before = state();

  // The project was open when the last host stopped.
  const server = host();
  const [skip] = server.restoreProjects().skipped;
  const details = { link: ".adept/events" };
  assert.deepEqual([skip.projectId, skip.code, skip.details], [projectId, "PROJECT_HAS_LINK", details]);
  await server.listen();
  const { client } = await HostClient.connect({ hostDir: path.join(base, "host"), transport: "ipc" });
  atEnd(() => client.close());
  const list = () => client.request("host.projects.list", {});
  assert.deepEqual((await list()).restore.skipped, [skip]);

  for (const options of [{}, { mustExist: true }, { mustExist: true, expectedProjectId: projectId }]) {
    await assert.rejects(client.request("host.projects.open", { root, ...options }), error => {
      const { code, details: found } = failureOf(error);
      assert.deepEqual([code, found], ["PROJECT_HAS_LINK", details], JSON.stringify(options));
      return true;
    });
  }
  assert.deepEqual(state(), before);
  const { projects, recent } = await list();
  assert.deepEqual(projects, []);
  assert.deepEqual([recent[0].projectId, recent[0].isOpen], [projectId, false]);

  fs.rmSync(link);
  fs.renameSync(outside, link);
  const opened = await client.request("host.projects.open", { root, mustExist: true, expectedProjectId: projectId });
  assert.equal(opened.projectId, projectId);
});

test("the identity is not read through a link, and the recent project stays on offer to tell why", async t => {
  for (const place of ["", "project.json"]) {
    const { base, make, host } = setup(t);
    const { root, dir, projectId } = make();
    const server = host();
    server.openProject(root);
    await server.closeProject(projectId);
    replaceByLink(path.join(dir, place), path.join(base, "outside"));
    const identity = path.join(dir, "project.json");
    // Whether the file itself is a link can be asked; `.adept` is asked before it.
    const { calls, stop } = watchFs(t, file => place === "" && path.resolve(file) === identity);
    const { readFileSync } = fs;
    const { readFile } = fs.promises;
    const read = [t.mock.method(fs, "readFileSync", readFileSync), t.mock.method(fs.promises, "readFile", readFile)];
    syncBuiltinESMExports();
    const recent = () =>
      (server as unknown as { listRecentProjects(): HostRecentProject[] })
        .listRecentProjects()
        .map(entry => [entry.projectId, entry.available]);

    assert.equal(failure(() => server.openProject(root, { mustExist: true })).code, "PROJECT_HAS_LINK", place);
    recent();
    // The list looks at the folder in the background.
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.deepEqual(recent(), [[projectId, true]], place);
    const files = read.flatMap(({ mock }) => mock.calls.map(call => path.resolve(String(call.arguments[0]))));
    for (const { mock } of read) mock.restore();
    stop();
    assert.deepEqual(calls, [], place);
    assert.ok(!files.includes(identity), place);
  }
});

test("`adept restore` does not look for a lock through a link", t => {
  const { base, make, atEnd } = setup(t);
  const { root, dir } = make();
  const holder = make("other");
  const held = new Project(holder.root);
  atEnd(() => held.close());
  fs.rmSync(dir, { recursive: true });
  fs.symlinkSync(holder.dir, dir, "junction");
  const cli = path.resolve(import.meta.dirname, "../src/cli.ts");
  const run = spawnSync(process.execPath, [cli, "restore", root, path.join(base, "archive.json")], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, ADEPT_HOST_DIR: path.join(base, "host") },
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Restore destination must be new/);
});
