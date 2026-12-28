// What is inside a folder (#206): a name that starts with two dots (`..data`) is, and only `..` leads out. The other
// ways out by the window's files and the terminal are in rpc-projects-params.test.ts and workspace-links.test.ts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProjectRuntime } from "../apps/server/src/handlers/shared.ts";
import { resolveStaticFile } from "../apps/server/src/index.ts";
import {
  getTurnDiff,
  listWorkspaceFiles,
  readWorkspaceFile,
  resolveWorkspaceFolder,
} from "../apps/server/src/workspace.ts";
import type { ServiceError } from "../packages/contracts/src/index.ts";
import {
  captureFrozenSnapshot,
  isInside,
  materializeSnapshot,
  resolveGitMountDirs,
  type GitRunnerOptions,
} from "../packages/execution/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { rpcHost } from "./rpc-fixture.ts";

/** A `project` with `..data/a.txt`, and beside it `secret.txt` and the folder `..data` with another `a.txt`. */
function folders(t: TestContext) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adept-inside-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const root = path.join(base, "project");
  fs.mkdirSync(path.join(root, "..data", "...deep"), { recursive: true });
  fs.writeFileSync(path.join(root, "..data", "a.txt"), "inside");
  fs.writeFileSync(path.join(root, "..data", "...deep", "b.txt"), "deep");
  fs.writeFileSync(path.join(root, "..hidden.txt"), "hidden");
  fs.writeFileSync(path.join(base, "secret.txt"), "outside");
  fs.mkdirSync(path.join(base, "..data"));
  fs.writeFileSync(path.join(base, "..data", "a.txt"), "outside");
  return { base, root };
}

/** Paths from the project that lead out of it. */
const WAYS_OUT = ["..", "../", "../secret.txt", "../..data/a.txt", "..data/../../secret.txt", "../project-2/a.txt"];
const withBackslashes = (value: string) => value.replaceAll("/", "\\");

test("isInside: the folder, what is in it, and every way out", () => {
  const rows: [paths: typeof path.posix, root: string, inside: string[], outside: string[]][] = [
    [
      path.posix,
      "/p/project",
      ["", ".", "a", "..data", "..data/a", "...", ".../a", "..a/../b", "a/..", "..\\a"],
      [...WAYS_OUT, "/", "/p", "/p/project-2", "/p/..data", "/etc/passwd"],
    ],
    [
      path.win32,
      "C:\\p\\project",
      ["", ".", "a", "..data", "..data/a", "..data\\a", "...", "..a\\..\\b", "C:/P/Project/..data", "\\p\\project\\a"],
      [
        ...WAYS_OUT,
        ...WAYS_OUT.map(withBackslashes),
        "C:\\",
        "C:/p",
        "C:\\p\\project-2",
        "C:\\p\\..data",
        "\\",
        "/p/other",
        "D:\\p\\project",
        "D:/p/project/..data",
        "\\\\server\\share\\p\\project",
        "//server/share/p/project",
        "\\\\?\\UNC\\server\\share\\a",
      ],
    ],
    [
      path.win32,
      "\\\\server\\share\\project",
      ["", "..data", "//server/share/project/..data/a"],
      [...WAYS_OUT, "\\\\server\\share", "\\\\server\\other\\project", "\\\\other\\share\\project", "C:\\project"],
    ],
  ];
  for (const [paths, root, inside, outside] of rows) {
    for (const place of inside) assert.equal(isInside(root, paths.resolve(root, place), paths), true, place);
    for (const place of outside) assert.equal(isInside(root, paths.resolve(root, place), paths), false, place);
  }
});

test("the files of the window and the terminal: `..data` is inside, everything else stays outside", async t => {
  const { base, root } = folders(t);
  assert.deepEqual(
    listWorkspaceFiles(root, "..data").map(f => f.path),
    ["..data/...deep", "..data/...deep/b.txt", "..data/a.txt"],
  );
  assert.equal(readWorkspaceFile(root, "..data/a.txt").content, "inside");
  assert.equal(readWorkspaceFile(root, "..data\\...deep\\b.txt").content, "deep");
  assert.equal(readWorkspaceFile(root, "..hidden.txt").content, "hidden");
  assert.equal(resolveWorkspaceFolder(root, "..data"), path.join(root, "..data"));

  const link = path.join(root, "..link");
  fs.symlinkSync(path.join(base, "..data"), link, process.platform === "win32" ? "junction" : "dir");
  const outside = [...WAYS_OUT, "..link", "..link/a.txt"];
  // A leading slash counts from the project here, so on Linux and macOS only a drive or a share would be a full path.
  if (process.platform === "win32") outside.push(base, path.join(base, "secret.txt"), "Z:\\a.txt", "Z:/..data/a.txt");
  for (const place of [...outside, ...outside.map(withBackslashes)]) {
    const refused = (err: ServiceError) => {
      assert.equal(err.failure.code, "INVALID_REQUEST", place);
      assert.match(err.failure.message, /escapes project root/, place);
      return true;
    };
    assert.throws(() => listWorkspaceFiles(root, place), refused);
    assert.throws(() => readWorkspaceFile(root, place), refused);
  }
  for (const place of ["..", "../..data", "..link", base, path.join(base, "..data"), path.parse(base).root])
    assert.throws(() => resolveWorkspaceFolder(root, place), /Folder escapes project root/, place);
  // The path of a diff is checked before git gets it. This runner answers like git in a repository without changes.
  const diffs: string[][] = [];
  const git = Object.assign(
    async (args: string[]) => {
      diffs.push(args);
      return { status: 0, stdout: "## main\n", stderr: "" };
    },
    { sandboxDriver: "none" },
  ) as unknown as Parameters<typeof getTurnDiff>[2];
  assert.equal((await getTurnDiff(root, "..data/a.txt", git)).isGitRepo, true);
  assert.deepEqual(diffs.at(-1), ["diff", "--no-color", "--", "..data/a.txt"]);
  await assert.rejects(getTurnDiff(root, "../secret.txt", git), /escapes project root/);
});

test("the static files: `..data` is inside the web root", t => {
  const { base, root } = folders(t);
  for (const place of ["/..data/a.txt", "/%2e%2edata/a.txt", "/..data%2fa.txt", "/..hidden.txt"])
    assert.equal(resolveStaticFile(root, place).status, 200, place);
  const full = path.join(base, "secret.txt");
  const outside = [...WAYS_OUT, full, full.replaceAll("\\", "/"), "//server/share/a.txt", "Z:/a.txt", ""];
  for (const place of [...outside, ...outside.map(withBackslashes)])
    for (const sent of ["/" + place, "/" + encodeURIComponent(place), "/" + place.replaceAll(".", "%2e")])
      // Nothing is served, not even for the empty path: this web root has no index.html.
      assert.equal(resolveStaticFile(root, sent).status, 404, sent);
});

test("the snapshot of a run: files in `..data` are frozen and written, and none from outside", t => {
  const { base, root } = folders(t);
  const project = new Project(root);
  try {
    const snapshot = captureFrozenSnapshot(project, root, "..data/a.txt", ["..hidden.txt"], { sandbox: "off" });
    assert.deepEqual(
      [snapshot.entrypoint.logicalPath, snapshot.inputs[0].logicalPath],
      ["..data/a.txt", "..hidden.txt"],
    );
    const input = path.join(base, "input");
    const { entrypointFile } = materializeSnapshot(project, snapshot, input);
    assert.equal(entrypointFile, path.join(input, "..data", "a.txt"));
    assert.equal(fs.readFileSync(entrypointFile, "utf8"), "inside");

    fs.symlinkSync(
      path.join(base, "..data"),
      path.join(root, "..link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    for (const place of [...WAYS_OUT, ...WAYS_OUT.map(withBackslashes), "..link/a.txt", path.join(base, "secret.txt")])
      assert.throws(
        () => captureFrozenSnapshot(project, root, place, [], { sandbox: "off" }),
        (err: ServiceError) => ["INVALID_REQUEST", "SANDBOX_DENIED"].includes(err.failure.code),
        place,
      );
  } finally {
    // Before the folder is removed.
    project.close();
  }
});

test("the folders that a sandboxed git may read: `..git` in the repository needs no mount of its own", t => {
  const { base, root } = folders(t);
  const mounts = (gitDir: string) => {
    fs.mkdirSync(path.resolve(root, gitDir), { recursive: true });
    fs.writeFileSync(path.join(root, ".git"), `gitdir: ${gitDir}\n`);
    return resolveGitMountDirs(root).roDirs.sort();
  };
  assert.deepEqual(mounts("..git"), [root]);
  assert.deepEqual(mounts("../..git"), [path.join(base, "..git"), root]);
});

test("a trusted project also trusts its folder `..data`, and no folder outside", async t => {
  const { server, projectId, root, base, send } = await rpcHost(t, () => {});
  await send("host.projects.trust.set", { projectId, trusted: true });
  fs.mkdirSync(path.join(root, "..data"));
  fs.mkdirSync(path.join(base, "..data"));
  const { projects } = server as unknown as { projects: Map<string, ProjectRuntime> };
  const { gitOptions } = projects.get(projectId)!.supervisor as unknown as {
    gitOptions: (workspaceRoot: string) => GitRunnerOptions;
  };
  for (const [folder, sandbox] of [
    [root, "off"],
    [path.join(root, "..data"), "off"],
    [path.join(base, "..data"), "required"],
    [base, "required"],
    [path.join(root, "none"), "required"],
  ])
    assert.equal(gitOptions(folder).sandbox, sandbox, folder);
});
