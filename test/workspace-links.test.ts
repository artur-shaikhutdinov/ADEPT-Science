// The list of the files of a project (`workspace.files.list`). A project can come from somebody else, and on Windows a link
// in it to `\\server\share` makes the computer contact that server as soon as somebody looks where the link leads.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { listWorkspaceFiles } from "../apps/server/src/workspace.ts";

function folder(t: { after: (fn: () => void) => void }) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adept-workspace-links-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 }));
  const root = path.join(base, "proj");
  for (const [name, text] of [
    ["model.py", "k = 4\n"],
    ["data/raw.csv", "t\n"],
    ["node_modules/x/index.js", ""],
    [".adept/objects/aa", ""],
    [".adept/project.json", "{}"],
  ]) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return { base, root };
}

const FILES = [
  { path: ".adept", name: ".adept", kind: "dir" },
  { path: "data", name: "data", kind: "dir" },
  { path: "data/raw.csv", name: "raw.csv", kind: "file", sizeBytes: 2 },
  { path: "model.py", name: "model.py", kind: "file", sizeBytes: 6 },
];

/** Calls `list` and returns the paths below `root` that any function of `fs` was given meanwhile. */
function touched(t: { mock: typeof import("node:test").mock }, root: string, list: () => unknown): string[] {
  const seen = new Set<string>();
  const names = [
    "existsSync",
    "lstatSync",
    "openSync",
    "readdirSync",
    "readlinkSync",
    "realpathSync",
    "statSync",
  ] as const;
  const { native } = fs.realpathSync;
  const mocks = names.map(name => {
    const real = fs[name] as (...args: unknown[]) => unknown;
    return t.mock.method(fs, name, ((...args: unknown[]) => {
      seen.add(path.relative(root, String(args[0])));
      return real(...args);
    }) as never);
  });
  fs.realpathSync.native = native;
  syncBuiltinESMExports();
  try {
    list();
  } finally {
    for (const mocked of mocks) mocked.mock.restore();
    syncBuiltinESMExports();
  }
  return [...seen].sort();
}

test("the list has the files and folders of the project, and leaves out what it always did", t => {
  const { root } = folder(t);
  assert.deepEqual(listWorkspaceFiles(root), FILES);
  assert.deepEqual(listWorkspaceFiles(root, "data"), [FILES[2]]);
});

test("a link is not in the list, wherever it leads, and nobody looks where that is", t => {
  const { base, root } = folder(t);
  const outside = path.join(base, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  // Junctions need no rights on Windows, where a symbolic link does.
  const links = {
    "to-outside": outside,
    "to-data": path.join(root, "data"),
    "data/up": root,
    "to-nothing": `${base}/none`,
  };
  for (const [name, target] of Object.entries(links)) fs.symlinkSync(target, path.join(root, name), "junction");
  let files: unknown;
  const paths = touched(t, root, () => (files = listWorkspaceFiles(root)));
  assert.deepEqual(files, FILES);
  assert.ok(paths.includes("model.py"), "the test sees what is looked at: " + paths.join());
  for (const name of Object.keys(links)) assert.ok(!paths.includes(path.normalize(name)), `${name} was looked at`);
});

test("a symbolic link to a file or to a server is not followed either", t => {
  const { root } = folder(t);
  try {
    fs.symlinkSync(path.join(root, "model.py"), path.join(root, "copy.py"), "file");
    // No server has this name, and nobody asks for it.
    fs.symlinkSync("\\\\adept.invalid\\share", path.join(root, "server"), "dir");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.skip("no right to make symbolic links");
  }
  const paths = touched(t, root, () => assert.deepEqual(listWorkspaceFiles(root), FILES));
  assert.ok(!paths.includes("copy.py") && !paths.includes("server"), paths.join());
});
