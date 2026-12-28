// @story US-070
// Where a blind reviewer works: in a new, empty folder outside the project, and nothing that the host gives it names the
// project. That is no sandbox: an agent that knows a path can still read it.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { defaultHostConfig, type HarnessProfile, type HarnessTransportKind } from "../packages/contracts/src/index.ts";
import { BUILTIN_HARNESS_PROFILES, HarnessManager, type ProfileStore } from "../packages/harness/src/index.ts";
import {
  createProbeFolder,
  createReviewFolder,
  hideProjectPath,
  sweepAgentFolders,
  withoutProjectPath,
} from "../packages/harness/src/review-folder.ts";
import { Project } from "../packages/storage/src/index.ts";

/** What an agent has seen of the world. */
type Seen = {
  cwd: string;
  mode: number;
  files: string[];
  argv: string[];
  env: Record<string, string>;
  asked: unknown[];
};

// An agent for all three protocols. In the folder `seen` next to it, it writes down all that it was given. A prompt with
// `LITTER` makes it leave files, folders and a link to the folder `outside` where it works.
const AGENT = `
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("curious-agent 1.0.0"); process.exit(0); }
const home = path.dirname(process.argv[1]);
const seen = {
  cwd: process.cwd(),
  mode: fs.statSync(".").mode & 0o777,
  files: fs.readdirSync("."),
  argv: process.argv.slice(2),
  env: process.env,
  asked: [],
};
const save = () => fs.writeFileSync(path.join(home, "seen", process.pid + ".json"), JSON.stringify(seen));
const litter = text => {
  if (!text.includes("LITTER")) return;
  fs.mkdirSync("a/b", { recursive: true });
  fs.writeFileSync("a/b/notes.txt", "x", { mode: 0o444 });
  fs.symlinkSync(path.join(home, "outside"), "link", "junction");
};
const out = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
save();
if (process.argv.includes("--print")) {
  let prompt = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) prompt += chunk;
  seen.asked.push(prompt);
  save();
  litter(prompt);
  out({ type: "result", result: "done" });
} else createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  seen.asked.push({ method, params });
  save();
  if (method === "session/new") out({ id, result: { sessionId: "s" } });
  else if (method === "thread/start") out({ id, result: { thread: { id: "t" } } });
  else if (method === "session/prompt") {
    litter(params.prompt[0].text);
    out({ id, result: { stopReason: "end_turn" } });
  } else if (method === "turn/start") {
    litter(params.input[0].text);
    out({ id, result: { turn: { id: "1" } } });
    out({ method: "turn/completed", params: { turn: { status: "completed" } } });
  } else if (id != null) out({ id, result: {} });
});
`;

const isWithin = (root: string, place: string) => {
  const relative = path.relative(root, place);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/** All strings in `value`, also the keys. */
const strings = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : value && typeof value === "object"
      ? Object.entries(value).flatMap(([key, entry]) => [key, ...strings(entry)])
      : [];

function setup(t: TestContext, transport: HarnessTransportKind) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adept-blind-folder-")));
  const home = path.join(base, "agent");
  for (const name of ["seen", "outside"]) fs.mkdirSync(path.join(home, name), { recursive: true });
  fs.writeFileSync(path.join(home, "outside", "keep.txt"), "keep");
  const executable = path.join(home, "agent.mjs");
  // Executable: on Linux and macOS a program without this bit counts as not installed.
  fs.writeFileSync(executable, AGENT, { mode: 0o755 });
  const root = path.join(base, "proj");
  const project = new Project(root);
  const profile: HarnessProfile = {
    ...BUILTIN_HARNESS_PROFILES.find(p => p.id === "codex")!,
    id: "acp:curious",
    transport,
    executable,
    arguments: transport === "stream-json" ? ["--print"] : [],
    envRefs: [],
  };
  const store = { get: (id: string) => (id === profile.id ? profile : undefined), list: () => [profile] };
  // As when the host was started from the project, in its virtual environment.
  const env = {
    ...process.env,
    PATH: [path.join(root, "node_modules", ".bin"), process.env.PATH].join(path.delimiter),
    VIRTUAL_ENV: path.join(root, ".venv"),
    CONDA_PREFIX: path.join(base, "conda"),
  };
  const scienceMcpPath = path.join(base, "science-mcp.mjs");
  fs.writeFileSync(scienceMcpPath, "");
  const manager = new HarnessManager(
    project,
    store as unknown as ProfileStore,
    { homeDir: base, env },
    { scienceMcpPath, getPolicy: () => defaultHostConfig() },
  );
  t.after(async () => {
    await manager.closeAll();
    project.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  /** One turn of a new session, and what its agent has seen. */
  const run = async (isBlindReview: boolean, prompt = "Look around") => {
    const { sessionId } = await manager.startSession({
      profileId: profile.id,
      allowUnverifiedAuth: true,
      isBlindReview,
      // Not for a blind review.
      cwd: root,
    });
    const before = new Set(transport === "stream-json" ? fs.readdirSync(path.join(home, "seen")) : []);
    const turn = await manager.sendTurn({ sessionId, prompt, awaitCompletion: true });
    assert.equal("outcome" in turn && turn.outcome, "completed");
    const file = fs.readdirSync(path.join(home, "seen")).find(name => !before.has(name))!;
    const seen = JSON.parse(fs.readFileSync(path.join(home, "seen", file), "utf8")) as Seen;
    fs.rmSync(path.join(home, "seen", file));
    return { sessionId, seen };
  };
  return { base, home, root, manager, run };
}

for (const transport of ["acp", "codex-app-server", "stream-json"] as const) {
  test(`${transport}: a blind reviewer starts in an empty folder, and nothing names the project`, async t => {
    const { home, root, manager, run } = setup(t, transport);
    const { sessionId, seen } = await run(true, "LITTER");
    assert.deepEqual(seen.files, []);
    assert.equal(isWithin(root, seen.cwd), false);
    assert.equal(path.dirname(seen.cwd), fs.realpathSync.native(os.tmpdir()));
    if (process.platform !== "win32") assert.equal(seen.mode, 0o700, "private to the user");
    const named = strings(seen).filter(text => text.toLowerCase().includes(root.toLowerCase()));
    assert.deepEqual(named, []);
    assert.doesNotMatch(JSON.stringify(seen.asked), /adept-science"?,"command|ADEPT_PROJECT_ROOT/);
    // The rest of the environment stays.
    assert.ok(seen.env.CONDA_PREFIX);
    assert.equal("VIRTUAL_ENV" in seen.env, false);
    const pathOf = (env: NodeJS.ProcessEnv) => Object.entries(env).find(([key]) => /^path$/i.test(key))![1];
    assert.equal(pathOf(seen.env), pathOf(process.env));
    // The project gets no files for an agent that does not work there.
    for (const name of ["mcp.json", "PLAYBOOK.md"]) assert.equal(fs.existsSync(path.join(root, ".adept", name)), false);

    // What the agent left goes with its session, but not what it linked to.
    assert.ok(fs.readdirSync(seen.cwd).includes("link"));
    await manager.closeSession(sessionId);
    assert.equal(fs.existsSync(seen.cwd), false);
    assert.deepEqual(fs.readdirSync(path.join(home, "outside")), ["keep.txt"]);

    // Two reviewers do not share a folder.
    const [first, second] = [await run(true), await run(true)];
    assert.notEqual(first.seen.cwd, second.seen.cwd);
    assert.deepEqual(second.seen.files, []);

    // Any other session works in the project, with its MCP server and playbook.
    const author = await run(false);
    assert.equal(author.seen.cwd, root);
    assert.equal(author.seen.env.VIRTUAL_ENV, path.join(root, ".venv"));
    if (transport === "acp") assert.match(JSON.stringify(author.seen.asked), /ADEPT_PROJECT_ROOT/);
    for (const name of ["mcp.json", "PLAYBOOK.md"]) assert.ok(fs.existsSync(path.join(root, ".adept", name)), name);

    await manager.closeAll();
    for (const { seen: blind } of [first, second]) assert.equal(fs.existsSync(blind.cwd), false);
    assert.ok(fs.existsSync(root));
  });
}

test("the folder of a reviewer that does not start is removed", async t => {
  const { home, manager } = setup(t, "acp");
  const made = t.mock.method(fs, "mkdtempSync");
  fs.writeFileSync(path.join(home, "agent.mjs"), "process.exit(1);", { mode: 0o755 });
  await assert.rejects(
    manager.startSession({ profileId: "acp:curious", allowUnverifiedAuth: true, isBlindReview: true }),
  );
  // The other one is for the question about its version.
  const folders = made.mock.calls.map(call => call.result as string);
  const names = folders.map(dir => path.basename(dir).slice(0, -6));
  assert.deepEqual(names.sort(), ["adept-agent-probe-", "adept-blind-review-"]);
  assert.deepEqual(folders.filter(fs.existsSync), []);
});

test("a folder that cannot be deleted is reported and does not stop the end of the session", async t => {
  const { manager, run } = setup(t, "acp");
  const { sessionId, seen } = await run(true);
  const reported = t.mock.method(console, "error", () => {});
  const failing = t.mock.method(fs.promises, "rm", async () => {
    throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  });
  await manager.closeSession(sessionId);
  assert.equal(failing.mock.callCount(), 1);
  assert.match(String(reported.mock.calls[0].arguments[0]), /EBUSY/);
  assert.equal(manager.listSessions()[0].live, false);
  failing.mock.restore();
  fs.rmdirSync(seen.cwd);
});

test("only the folder that was created is deleted, not what has taken its place", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-blind-place-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const reported = t.mock.method(console, "error", () => {});
  const precious = path.join(base, "precious");
  fs.mkdirSync(precious);
  fs.writeFileSync(path.join(precious, "keep.txt"), "keep");
  const places: [label: string, put: (dir: string) => void, clear: (dir: string) => void][] = [
    ["a link", dir => fs.symlinkSync(precious, dir, "junction"), dir => fs.unlinkSync(dir)],
    ["another folder", dir => fs.renameSync(precious, dir), dir => fs.renameSync(dir, precious)],
  ];
  for (const [label, put, clear] of places) {
    const folder = createReviewFolder(path.join(base, "proj"));
    // Kept, so that the new folder cannot get the same number.
    fs.renameSync(folder.dir, path.join(base, label));
    put(folder.dir);
    await folder.remove();
    assert.deepEqual(fs.readdirSync(folder.dir), ["keep.txt"], label);
    clear(folder.dir);
  }
  assert.equal(reported.mock.callCount(), places.length);
  const gone = createReviewFolder(path.join(base, "proj"));
  fs.rmdirSync(gone.dir);
  await gone.remove();
  assert.equal(reported.mock.callCount(), places.length, "nothing to delete is no error");
});

test("a temporary folder in the project is refused: a reviewer there would be in the project", () => {
  for (const root of [os.tmpdir(), path.dirname(fs.realpathSync(os.tmpdir()))]) {
    assert.throws(() => createReviewFolder(root), /temporary folder .* is in the project/);
  }
});

test("sweepAgentFolders deletes only the old folders of agents", async t => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "adept-blind-sweep-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const [temp, outside] = ["temp", "outside"].map(name => path.join(base, name));
  for (const dir of [temp, outside]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
  // Never the temporary folder of this computer. This one is behind a link, as on macOS.
  fs.symlinkSync(temp, path.join(base, "link"), "junction");
  let link = "link";
  t.mock.method(os, "tmpdir", () => path.join(base, link));
  const reported = t.mock.method(console, "error", () => {});

  const left = createReviewFolder(path.join(base, "proj")).dir;
  assert.equal(path.dirname(left), temp);
  const asked = createProbeFolder().dir;
  assert.equal(path.dirname(asked), temp);
  fs.mkdirSync(path.join(left, "a"));
  fs.writeFileSync(path.join(left, "a", "notes.txt"), "x", { mode: 0o444 });
  fs.symlinkSync(outside, path.join(left, "a", "link"), "junction");
  const named = (name: string) => path.join(temp, name);
  const others = ["adept-blind-review-", "abcde", "abcdefg", "abc.ef", "abcdef.bak"].map((end, i) =>
    i ? "adept-blind-review-" + end : end,
  );
  others.push("adept-agent-probe-mine", "adept-agent-abcdef");
  others.push("old-adept-blind-review-abcdef", "ADEPT-blind-review-abcdeg", "adept-blind-folder-abcdef");
  for (const name of others) fs.mkdirSync(named(name));
  fs.writeFileSync(named("adept-blind-review-aFile1"), "x");
  fs.symlinkSync(outside, named("adept-blind-review-aLink1"), "junction");
  others.push("adept-blind-review-aFile1", "adept-blind-review-aLink1");
  const all = fs.readdirSync(temp).sort();
  assert.equal(all.length, others.length + 2);

  // Not yet a day old, whatever the agent has done to the time of its folder.
  const [hour, now] = [60 * 60 * 1000, Date.now()];
  const files = () => fs.readdirSync(temp).sort();
  await sweepAgentFolders(now + 23 * hour);
  fs.utimesSync(left, 0, 0);
  await sweepAgentFolders();
  assert.deepEqual(files(), all);
  if (process.getuid) {
    // Of another user.
    const mine = process.getuid();
    const uid = t.mock.method(process as { getuid: () => number }, "getuid", () => mine + 1);
    await sweepAgentFolders(now + 25 * hour);
    uid.mock.restore();
    assert.deepEqual(files(), all);
  }
  assert.equal(reported.mock.callCount(), 0);

  // One that cannot be deleted is reported and stops neither the others nor the host.
  const second = createReviewFolder(path.join(base, "proj")).dir;
  const { rm } = fs.promises;
  const failing = t.mock.method(fs.promises, "rm", async (...args: Parameters<typeof rm>) => {
    if (args[0] === left) throw new Error("EBUSY");
    return rm(...args);
  });
  await sweepAgentFolders(now + 25 * hour);
  failing.mock.restore();
  assert.deepEqual([left, second, asked].map(fs.existsSync), [true, false, false]);
  assert.equal(reported.mock.callCount(), 1);
  assert.match(String(reported.mock.calls[0].arguments[0]), /EBUSY/);

  await sweepAgentFolders(now + 25 * hour);
  assert.deepEqual(files(), others.sort());
  assert.deepEqual(fs.readdirSync(outside), ["keep.txt"]);
  assert.equal(reported.mock.callCount(), 1);

  link = "none";
  await sweepAgentFolders(now + 25 * hour);
  assert.match(String(reported.mock.calls[1].arguments[0]), /ENOENT/);
});

test("withoutProjectPath removes what names the project and nothing else", () => {
  const at = (...parts: string[]) => path.join(os.tmpdir(), ...parts);
  const root = at("no such folder", "proj");
  const { delimiter } = path;
  const env = {
    PATH: [at("bin"), path.join(root, "bin"), root, at("no such folder", "proj2")].join(delimiter),
    VIRTUAL_ENV: root,
    NODE_OPTIONS: `--require "${path.join(root, "hook.cjs")}"`,
    NODE_EXTRA: `--import=${pathToFileURL(path.join(root, "hook.mjs"))}`,
    CONDA_PREFIX: at("no such folder", "proj2"),
    HOME: at("no such folder"),
    LANG: "C",
    ...(process.platform === "win32" ? { TERM: root.toUpperCase().replaceAll("\\", "/") + "/x" } : {}),
  };
  assert.deepEqual(withoutProjectPath(env, root, at("home")), {
    PATH: [at("bin"), at("no such folder", "proj2")].join(delimiter),
    CONDA_PREFIX: env.CONDA_PREFIX,
    HOME: env.HOME,
    LANG: "C",
  });
  // Every agent needs its home folder, so a project that contains it cannot be hidden.
  assert.deepEqual(withoutProjectPath(env, root, path.join(root, "me")), env);
});

test("hideProjectPath replaces the path of the project in every spelling, and nothing else", () => {
  const parent = path.join(path.parse(os.tmpdir()).root, "no such folder", "50% (a+b) #1", "Ж");
  const root = path.join(parent, "proj.x");
  const venv = path.join(root, "venv", "python");
  const rest = venv.slice(root.length);
  const slashes = root.replaceAll("\\", "/");
  const ignoresCase = process.platform !== "linux";
  const hidden: [text: string, expected: string][] = [
    [root, "<PROJECT_ROOT>"],
    [root + path.sep, "<PROJECT_ROOT>" + path.sep],
    [venv, "<PROJECT_ROOT>" + rest],
    [slashes + "/venv/python", "<PROJECT_ROOT>/venv/python"],
    [`-I${slashes}/include:${venv};x`, `-I<PROJECT_ROOT>/include:<PROJECT_ROOT>${rest};x`],
    [`At (${root}), "${root}" and ${root}.`, 'At (<PROJECT_ROOT>), "<PROJECT_ROOT>" and <PROJECT_ROOT>.'],
    // JSON within a text, once and twice.
    [JSON.stringify({ exe: venv }), JSON.stringify({ exe: "<PROJECT_ROOT>" + rest })],
    [JSON.stringify(JSON.stringify([root])), JSON.stringify(JSON.stringify(["<PROJECT_ROOT>"]))],
    // In another case, also of the drive letter: the same path where the file system does not tell them apart.
    [venv.toUpperCase(), ignoresCase ? "<PROJECT_ROOT>" + rest.toUpperCase() : venv.toUpperCase()],
    [venv.toLowerCase(), ignoresCase ? "<PROJECT_ROOT>" + rest.toLowerCase() : venv.toLowerCase()],
  ];
  for (const [text, expected] of hidden) assert.equal(hideProjectPath(text, root), expected);
  assert.match(String(hideProjectPath(pathToFileURL(venv).href, root)), /^file:\/*<PROJECT_ROOT>\/venv\/python$/);
  for (const other of ["proj.x2", "proj.x-old", "proj.x.bak", "proj.x%20copy", "proj", "projax", "proj.xЖ"]) {
    const text = path.join(parent, other, "python");
    assert.equal(hideProjectPath(text, root), text);
  }
  assert.equal(hideProjectPath(parent, root), parent);

  // Keys too, and two spellings of one path are still two entries.
  const environment = {
    runtime: { exe: venv, version: "3.13" },
    roots: [root, null, 1, true, { [root]: "a", [slashes + "/"]: "b", [root + "/"]: "c", ["__proto__"]: "d" }],
  };
  const before = structuredClone(environment);
  assert.equal(
    JSON.stringify(hideProjectPath(environment, root)),
    JSON.stringify({
      runtime: { exe: "<PROJECT_ROOT>" + rest, version: "3.13" },
      roots: [
        "<PROJECT_ROOT>",
        null,
        1,
        true,
        Object.fromEntries(
          process.platform === "win32"
            ? [
                ["<PROJECT_ROOT>", "a"],
                ["<PROJECT_ROOT>/", "b"],
                ["<PROJECT_ROOT>/'", "c"],
                ["__proto__", "d"],
              ]
            : // Here the last two are the same key.
              [
                ["<PROJECT_ROOT>", "a"],
                ["<PROJECT_ROOT>/", "c"],
                ["__proto__", "d"],
              ],
        ),
      ],
    }),
  );
  assert.deepEqual(environment, before, "the original stays");
});

test("hideProjectPath: a project behind a link has two paths", t => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "adept-blind-link-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const real = path.join(base, "real", "proj");
  fs.mkdirSync(real, { recursive: true });
  fs.symlinkSync(path.join(base, "real"), path.join(base, "link"), "junction");
  const linked = path.join(base, "link", "proj");
  assert.deepEqual(hideProjectPath([linked, real, linked + "2", real + "2"], linked), [
    "<PROJECT_ROOT>",
    "<PROJECT_ROOT>",
    linked + "2",
    real + "2",
  ]);
});

test("hideProjectPath: a project that is a whole drive, a share or a folder with a short path", t => {
  // No question to the network for the share.
  t.mock.method(fs.realpathSync, "native", (place: string) => place);
  const cases: [root: string, text: string, expected: string][] =
    process.platform === "win32"
      ? [
          [
            "Q:\\",
            "q:\\venv;Q:/x Q: https://a cmdq:/c",
            "<PROJECT_ROOT>\\venv;<PROJECT_ROOT>/x <PROJECT_ROOT> https://a cmdq:/c",
          ],
          ["S:\\", "https://a s:\\x", "https://a <PROJECT_ROOT>\\x"],
          ["\\\\no-host\\d\\p", "\\\\No-Host\\d\\p\\x //no-host/d/p2", "<PROJECT_ROOT>\\x //no-host/d/p2"],
        ]
      : [
          ["/", "/usr/bin a/b", "/usr/bin a/b"],
          [
            "/nosrv",
            "/nosrv/x /data/nosrv/x /data//nosrv -L/nosrv",
            "<PROJECT_ROOT>/x /data/nosrv/x /data//nosrv -L<PROJECT_ROOT>",
          ],
        ];
  for (const [root, text, expected] of cases) assert.equal(hideProjectPath(text, root), expected);
});
