// @story US-042, US-126
// The params of the script run methods (R2 step 3, #62): what the CLI and the packaged host test send, and odd input. A
// row is one request and its outcome, "ok" or the failure code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { validateScriptRunSpec, type ServiceError } from "../packages/contracts/src/index.ts";
import { isFullPath, probeSandbox } from "../packages/execution/src/index.ts";
import type { Project } from "../packages/storage/src/index.ts";
import { rpcHost, type Row } from "./rpc-fixture.ts";

const LOG = "0123456789";

/** Commits attempt `old` with ten bytes on stdout and an unknown outcome. */
function seedRun(project: Project) {
  const source = project.put(Buffer.from("print(1)"));
  const target = project.json({ k: 4 });
  const environment = project.json({ runtime: "test" });
  // A grant in the journal is not checked again: this field is refused in a new request.
  const grant = { ...DEFAULT_GRANT, later: 1 };
  project.commit({
    requestId: "old/run",
    type: "RunRequested",
    data: { attempt: "old", target, source, environment, grant },
  });
  const digest = project.put(Buffer.from(LOG));
  project.commit({
    requestId: "old/chunk",
    type: "AttemptChunkCommitted",
    data: { attempt: "old", stream: "stdout", chunkIndex: 0, byteOffset: 0, byteLength: LOG.length, digest },
  });
  project.commit({
    requestId: "old/end",
    type: "AttemptTerminal",
    data: { attempt: "old", outcome: "unknown", exitCode: null, signal: null, reason: "host stopped" },
  });
}

/** The project, wrong in the same ways for every method. */
const projectRows = (valid: Record<string, unknown>): Row[] => [
  ["no project", valid, undefined, "INVALID_REQUEST"],
  ["project of another type", { ...valid, projectId: 5 }, undefined, "INVALID_REQUEST"],
  ["unknown project", valid, { projectId: "nope" }, "PROJECT_NOT_OPEN"],
  ["unknown project, no params", undefined, { projectId: "nope" }, "PROJECT_NOT_OPEN"],
];

const DEFAULT_GRANT = {
  network: "deny",
  timeoutMs: 60_000,
  maxMemoryMiB: 1024,
  maxProcesses: 64,
  maxOutputBytes: 16 * 1024 * 1024,
  allowEnv: [],
  requireOsSandbox: true,
};

async function runHost(t: { after: (fn: () => unknown) => void }) {
  const host = await rpcHost(t, seedRun);
  fs.writeFileSync(path.join(host.root, "a.py"), "print('ok')\n");
  fs.mkdirSync(path.join(host.root, "sub"));
  fs.writeFileSync(path.join(host.root, "sub", "b.py"), "X = 1\n");
  const meta = { projectId: host.projectId };
  /** Waits until no run is active: the host does not stop them when it closes. */
  const settled = async () => {
    const started = host.journal().filter(e => e.type === "RunRequested").length;
    const ended = () => host.journal().filter(e => e.type === "AttemptTerminal").length;
    for (let i = 0; i < 600 && ended() < started; i++) await pause(50);
    assert.equal(ended(), started, "every run ended");
  };
  return { ...host, meta, settled };
}

test("exec.run.start: the specification, flat or in `spec`, and the workspace", async t => {
  if (probeSandbox().driver === "none") return t.skip("no OS sandbox on this host");
  const { base, root, projectId, meta, check, send, journal, settled } = await runHost(t);
  let n = 0;
  /** A valid specification with new IDs. */
  const spec = (more = {}) => ({ attemptId: `a${++n}`, requestId: `q${n}`, entrypointPath: "a.py", ...more });
  const other = path.join(base, "other");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "c.py"), "print('other')\n");

  await check("exec.run.start", [
    ["as the CLI sends it", { spec: spec() }, meta, "ok"],
    ["CLI with a workspace", { spec: spec({ entrypointPath: "c.py" }), workspaceRoot: other }, meta, "ok"],
    ["flat, project in params (packaged host test)", spec({ projectId, runtime: "python" }), undefined, "ok"],
    [
      "project by root, null workspace, unknown fields",
      { spec: spec({ x: 1 }), workspaceRoot: null, y: 1 },
      { projectId: root },
      "ok",
    ],
    ["null fields", { spec: spec({ inputPaths: null, args: null, runtime: null, grant: null }) }, meta, "ok"],
    ["null spec means flat", { ...spec(), spec: null }, meta, "ok"],
    ["empty grant", { spec: spec({ grant: {} }) }, meta, "ok"],
    [
      "other IDs in meta and beside the spec",
      { spec: spec(), attemptId: 5, requestId: 5 },
      { projectId, requestId: "m" },
      "ok",
    ],
    ["flat, another request ID in meta", spec(), { projectId, requestId: "m" }, "ok"],
    ["request ID in meta of another type", { spec: spec() }, { projectId, requestId: 5 }, "ok"],

    ["no params", undefined, meta, "INVALID_REQUEST"],
    ["params that are not an object", "x", meta, "INVALID_REQUEST"],
    ["spec of another type", { spec: "x" }, meta, "INVALID_REQUEST"],
    ["empty text as spec", { ...spec(), spec: "" }, meta, "INVALID_REQUEST"],
    ["spec in an array", { spec: [spec()] }, meta, "INVALID_REQUEST"],
    ["no attempt", { spec: spec({ attemptId: undefined }) }, meta, "INVALID_REQUEST"],
    ["attempt of another type", { spec: spec({ attemptId: 5 }) }, meta, "INVALID_REQUEST"],
    ["attempt that leaves the folder", { spec: spec({ attemptId: "../x" }) }, meta, "INVALID_REQUEST"],
    ["attempt is a folder", { spec: spec({ attemptId: ".." }) }, meta, "INVALID_REQUEST"],
    ["no request ID", { spec: spec({ requestId: undefined }) }, meta, "INVALID_REQUEST"],
    [
      "request ID only beside the spec",
      { spec: spec({ requestId: undefined }), requestId: "z" },
      meta,
      "INVALID_REQUEST",
    ],
    [
      "request ID only in meta",
      { spec: spec({ requestId: undefined }) },
      { projectId, requestId: "z" },
      "INVALID_REQUEST",
    ],
    ["flat, request ID only in meta", spec({ requestId: undefined }), { projectId, requestId: "z" }, "INVALID_REQUEST"],
    ["request ID of another type", { spec: spec({ requestId: { q: 1 } }) }, meta, "INVALID_REQUEST"],
    ["no entrypoint", { spec: spec({ entrypointPath: undefined }) }, meta, "INVALID_REQUEST"],
    ["entrypoint of another type", { spec: spec({ entrypointPath: ["a.py"] }) }, meta, "INVALID_REQUEST"],
    ["entrypoint outside", { spec: spec({ entrypointPath: "../a.py" }) }, meta, "INVALID_REQUEST"],
    ["absolute entrypoint", { spec: spec({ entrypointPath: path.join(root, "a.py") }) }, meta, "INVALID_REQUEST"],
    ["missing entrypoint", { spec: spec({ entrypointPath: "zz.py" }) }, meta, "INVALID_REQUEST"],
    ["input outside", { spec: spec({ inputPaths: ["sub/../../x"] }) }, meta, "INVALID_REQUEST"],
    ["input of another type", { spec: spec({ inputPaths: [5] }) }, meta, "INVALID_REQUEST"],
    ["inputs as text", { spec: spec({ inputPaths: "sub/b.py" }) }, meta, "INVALID_REQUEST"],
    ["inputs as an object", { spec: spec({ inputPaths: { 0: "sub/b.py" } }) }, meta, "INVALID_REQUEST"],
    ["args as text", { spec: spec({ args: "x" }) }, meta, "INVALID_REQUEST"],
    ["arg of another type", { spec: spec({ args: [5] }) }, meta, "INVALID_REQUEST"],
    ["unknown runtime", { spec: spec({ runtime: "ruby" }) }, meta, "INVALID_REQUEST"],
    ["used attempt, unknown outcome", { spec: spec({ attemptId: "old" }) }, meta, "ATTEMPT_UNCERTAIN"],
    ["used attempt and a wrong grant", { spec: spec({ attemptId: "old", grant: 5 }) }, meta, "INVALID_REQUEST"],
    ["missing workspace", { spec: spec(), workspaceRoot: path.join(base, "zz") }, meta, "SERVICE_ERROR"],
    // It would be the working directory of the host.
    ["empty workspace", { spec: spec(), workspaceRoot: "" }, meta, "INVALID_REQUEST"],
    ["workspace of another type", { spec: spec(), workspaceRoot: 5 }, meta, "INVALID_REQUEST"],
    ["workspace in an array", { spec: spec(), workspaceRoot: [root] }, meta, "INVALID_REQUEST"],
    ...projectRows({ spec: spec() }),
    ["unknown project, wrong spec", { spec: 5 }, { projectId: "nope" }, "PROJECT_NOT_OPEN"],
  ]);
  await settled();
  // The attempt has a result now.
  await check("exec.run.start", [["used attempt", { spec: spec({ attemptId: "a1" }) }, meta, "ATTEMPT_ACTIVE"]]);

  // What the journal keeps of a request: normalized paths, the full grant, and the request ID of the specification.
  const run = async (more = {}) => {
    const sent = spec(more);
    const started = await send("exec.run.start", { spec: sent, requestId: "m" }, { projectId, requestId: "m" });
    await settled();
    const event = journal().find(e => e.type === "RunRequested" && e.data.attempt === sent.attemptId)!;
    assert.equal(event.requestId, sent.requestId);
    assert.deepEqual(event.data.grant, started.grant);
    return event.data;
  };
  const plain = await run();
  assert.deepEqual(plain.grant, DEFAULT_GRANT);
  assert.equal(plain.runtime, "python");
  const full = await run({
    entrypointPath: "./sub\\b.py",
    inputPaths: ["a.py", "sub//b.py", "./a.py"],
    grant: { network: null, timeoutMs: 5000, allowEnv: ["B_1", "A", "B_1"], requiredControls: [] },
  });
  assert.deepEqual(full.grant, { ...DEFAULT_GRANT, timeoutMs: 5000, allowEnv: ["A", "B_1"] });
  const snapshot = full.snapshot as { entrypoint: { logicalPath: string }; inputs: { logicalPath: string }[] };
  assert.equal(snapshot.entrypoint.logicalPath, "sub/b.py");
  assert.deepEqual(
    snapshot.inputs.map(i => i.logicalPath),
    ["a.py"],
  );
});

test("exec.run.start: a workspace that depends on the working directory of the host is refused", async t => {
  const { root, meta, send, journal } = await runHost(t);
  const events = journal().length;
  const files = () => fs.readdirSync(path.join(root, ".adept"), { recursive: true }).sort();
  const before = files();
  // The entrypoint exists in the working directory of this process, which is the host here.
  const spec = { attemptId: "x", requestId: "x", entrypointPath: "package.json" };
  assert.ok(fs.existsSync(spec.entrypointPath));
  const cwd = process.cwd();
  const { root: drive } = path.parse(cwd);
  const byDrive = [drive.slice(0, 2), drive.slice(0, 2) + ".", cwd.slice(2), cwd.slice(2).replaceAll("\\", "/")];
  const relative = [".", "./", "test/..", " " + cwd, ...(process.platform === "win32" ? byDrive : ["C:\\x", "C:/x"])];
  for (const workspaceRoot of relative) {
    await assert.rejects(send("exec.run.start", { spec, workspaceRoot }, meta), (err: ServiceError) => {
      assert.equal(err.failure.code, "INVALID_REQUEST", workspaceRoot);
      assert.match(err.failure.message, /^workspaceRoot must be an absolute path/, workspaceRoot);
      return true;
    });
  }
  assert.equal(journal().length, events, "a refused request is not in the journal");
  assert.deepEqual(files(), before, "a refused request writes nothing");
});

test("exec.run.start: a request ID that was used before is refused before anything is written", async t => {
  const { root, meta, check, journal } = await runHost(t);
  const events = journal().length;
  const files = () => fs.readdirSync(path.join(root, ".adept"), { recursive: true }).sort();
  const before = files();
  const run = (attemptId: string, requestId: string) => ({ spec: { attemptId, requestId, entrypointPath: "a.py" } });
  await check("exec.run.start", [
    ["request ID of another run", run("new", "old/run"), meta, "REQUEST_ID_REUSED"],
    ["request ID of another kind of event", run("new", "old/chunk"), meta, "REQUEST_ID_REUSED"],
    ["the same run again", run("old", "old/run"), meta, "ATTEMPT_UNCERTAIN"],
  ]);
  assert.deepEqual(files(), before);
  assert.equal(journal().length, events);
});

test("exec.run.start: an attempt ID that is too long for its folder is refused before anything is written", async t => {
  const { root, meta, check, journal, settled } = await runHost(t);
  const attempts = path.join(root, ".adept", "runtime", "attempts");
  // Windows also limits the whole path of the folder in which the run starts.
  const longest = process.platform === "win32" ? 258 - path.join(attempts, "x", "out").length + 1 : 255;
  const run = (length: number) => ({
    spec: { attemptId: "a".repeat(length), requestId: `q${length}`, entrypointPath: "a.py" },
  });
  const events = journal().length;
  await check("exec.run.start", [
    ["one character too many", run(longest + 1), meta, "INVALID_REQUEST"],
    ["longer than any folder name", run(256), meta, "INVALID_REQUEST"],
    ["longer than any request ID", run(513), meta, "INVALID_REQUEST"],
  ]);
  // The limit of the contract, which on Windows is never reached: the path is too long before.
  assert.doesNotThrow(() => validateScriptRunSpec(run(255).spec));
  assert.throws(() => validateScriptRunSpec(run(256).spec), /attemptId must have at most 255 characters/);
  assert.equal(journal().length, events);
  assert.deepEqual(fs.readdirSync(attempts), []);

  if (probeSandbox().driver === "none") return;
  await check("exec.run.start", [["the longest that works", run(longest), meta, "ok"]]);
  await settled();
  const end = journal().find(e => e.type === "AttemptTerminal" && e.data.attempt === "a".repeat(longest));
  assert.equal(end?.data.outcome, "completed", String(end?.data.reason));
});

test("adept run: a relative workspace is resolved from the working directory of the CLI", async t => {
  const { base, root } = await runHost(t);
  fs.mkdirSync(path.join(base, "other"));
  // The attempt was used before, so nothing starts: this answer comes after the check of the workspace.
  const spec = JSON.stringify({ attemptId: "old", requestId: "q", entrypointPath: "a.py" });
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const env = { ...process.env, ADEPT_HOST_DIR: path.join(base, "host") };
  const run = promisify(execFile)(process.execPath, [cli, "run", root, spec, "other"], { cwd: base, env });
  await assert.rejects(run, (err: { stderr: string }) => JSON.parse(err.stderr).code === "ATTEMPT_UNCERTAIN");
});

test("isFullPath: the same place for every working directory and drive", () => {
  const rows: [value: string, windows: boolean, posix: boolean][] = [
    ["C:\\x", true, false],
    ["c:/x", true, false],
    ["C:\\", true, false],
    ["C:\\a\\..\\b", true, false],
    ["\\\\server\\share", true, false],
    ["\\\\server\\share\\x", true, false],
    ["//server/share/x", true, true],
    ["\\\\?\\C:\\x", true, false],
    ["C:", false, false],
    ["C:x", false, false],
    ["\\x", false, false],
    ["/x", false, true],
    ["/", false, true],
    ["\\", false, false],
    ["\\\\server", false, false],
    ["///x", false, true],
    ["x", false, false],
    ["./x", false, false],
    ["../x", false, false],
    ["~/x", false, false],
    [" /x", false, false],
    ["", false, false],
  ];
  for (const [value, windows, posix] of rows) {
    assert.equal(isFullPath(value, path.win32), windows, `Windows: ${value}`);
    assert.equal(isFullPath(value, path.posix), posix, `POSIX: ${value}`);
  }
});

test("exec.run.start: every limit of the sandbox grant is checked", async t => {
  const { meta, check, journal } = await runHost(t);
  const events = journal().length;
  const row = (label: string, grant: unknown): Row => [
    label,
    { spec: { attemptId: "x", requestId: "x", entrypointPath: "a.py", grant } },
    meta,
    "INVALID_REQUEST",
  ];
  const outside = (name: string, min: number, max: number) =>
    [min - 1, max + 1, min + 0.5, String(min), true, [min]].map(v =>
      row(`${name} ${JSON.stringify(v)}`, { [name]: v }),
    );
  await check("exec.run.start", [
    row("text", "deny"),
    row("number", 5),
    row("array", []),
    row("false", false),
    row("zero", 0),
    row("empty text", ""),
    row("misspelled field", { requiredControl: ["net-deny"] }),
    row("unknown field beside valid ones", { network: "deny", timeoutMs: 5000, x: null }),
    row("name of an object method", { toString: 1 }),
    row("__proto__ from JSON", JSON.parse('{"__proto__": {"network": "loopback"}}')),
    row("network", { network: "allow" }),
    row("network of another type", { network: ["deny"] }),
    ...outside("timeoutMs", 100, 600_000),
    ...outside("maxMemoryMiB", 32, 65_536),
    ...outside("maxProcesses", 1, 512),
    ...outside("maxOutputBytes", 256, 64 * 1024 * 1024),
    row("allowEnv as text", { allowEnv: "PATH" }),
    row("allowEnv with a value", { allowEnv: ["A=1"] }),
    row("allowEnv entry of another type", { allowEnv: [5] }),
    row("requireOsSandbox as text", { requireOsSandbox: "false" }),
    row("requireOsSandbox as a number", { requireOsSandbox: 0 }),
    row("requiredControls as text", { requiredControls: "net-deny" }),
    row("unknown control", { requiredControls: ["net-deny", "x"] }),
    row("control of another type", { requiredControls: [["net-deny"]] }),
  ]);
  assert.equal(journal().length, events, "a refused grant leaves nothing in the journal");
});

test("exec.run.status: attempt", async t => {
  const { root, projectId, meta, check, send } = await runHost(t);
  await check("exec.run.status", [
    ["as the CLI sends it", { attemptId: "old" }, meta, "ok"],
    ["project in params (packaged host test)", { projectId, attemptId: "old" }, undefined, "ok"],
    ["unknown fields, project by root", { attemptId: "old", later: 1, requestId: 5 }, { projectId: root }, "ok"],
    ["unknown attempt", { attemptId: "zz" }, meta, "ATTEMPT_NOT_FOUND"],
    ["blank around", { attemptId: " old " }, meta, "ATTEMPT_NOT_FOUND"],
    ["no attempt", {}, meta, "INVALID_REQUEST"],
    ["empty attempt", { attemptId: "" }, meta, "INVALID_REQUEST"],
    ["attempt of another type", { attemptId: 5 }, meta, "INVALID_REQUEST"],
    ["params that are not an object", "x", meta, "INVALID_REQUEST"],
    ["attempt in an array", { attemptId: ["old"] }, meta, "INVALID_REQUEST"],
    ...projectRows({ attemptId: "old" }),
  ]);
  const status = await send("exec.run.status", { attemptId: "old" }, meta);
  assert.equal(status.lifecycle, "unknown");
  assert.equal(status.stdoutCommittedBytes, LOG.length);
  assert.deepEqual(status.grant, { ...DEFAULT_GRANT, later: 1 });
});

test("exec.run.logs: attempt, stream and range", async t => {
  const { projectId, meta, check, send } = await runHost(t);
  const logs = (more = {}) => ({ attemptId: "old", ...more });
  await check("exec.run.logs", [
    ["as the CLI sends it", logs({ stream: "stdout", byteOffset: 0, maxBytes: 65536 }), meta, "ok"],
    ["only the attempt, project in params (packaged host test)", logs({ projectId }), undefined, "ok"],
    ["null fields, unknown fields", logs({ stream: null, byteOffset: null, maxBytes: null, x: 1 }), meta, "ok"],
    [
      "stderr, past the end, the largest page",
      logs({ stream: "stderr", byteOffset: 99, maxBytes: 1 << 20 }),
      meta,
      "ok",
    ],
    ["unknown attempt", logs({ attemptId: "zz" }), meta, "ATTEMPT_NOT_FOUND"],
    ["no attempt", {}, meta, "INVALID_REQUEST"],
    ["attempt of another type", logs({ attemptId: 5 }), meta, "INVALID_REQUEST"],
    ["params that are not an object", "x", meta, "INVALID_REQUEST"],
    ["unknown attempt and a wrong stream", { attemptId: "zz", stream: "x" }, meta, "INVALID_REQUEST"],
    ["unknown stream", logs({ stream: "stdin" }), meta, "INVALID_REQUEST"],
    ["empty stream", logs({ stream: "" }), meta, "INVALID_REQUEST"],
    ["negative offset", logs({ byteOffset: -1 }), meta, "INVALID_REQUEST"],
    ["fractional offset", logs({ byteOffset: 0.5 }), meta, "INVALID_REQUEST"],
    ["offset that is not a number", logs({ byteOffset: "x" }), meta, "INVALID_REQUEST"],
    ["no bytes", logs({ maxBytes: 0 }), meta, "INVALID_REQUEST"],
    ["too many bytes", logs({ maxBytes: (1 << 20) + 1 }), meta, "INVALID_REQUEST"],
    ["attempt in an array", logs({ attemptId: ["old"] }), meta, "INVALID_REQUEST"],
    ["offset as text", logs({ byteOffset: "3" }), meta, "INVALID_REQUEST"],
    ["offset as empty text", logs({ byteOffset: "" }), meta, "INVALID_REQUEST"],
    ["offset as a flag", logs({ byteOffset: true }), meta, "INVALID_REQUEST"],
    ["offset in an array", logs({ byteOffset: [3] }), meta, "INVALID_REQUEST"],
    ["size as text", logs({ maxBytes: "3" }), meta, "INVALID_REQUEST"],
    ["size as a flag", logs({ maxBytes: true }), meta, "INVALID_REQUEST"],
    ...projectRows(logs()),
  ]);
  assert.equal((await send("exec.run.logs", logs({ byteOffset: 3, maxBytes: 4 }), meta)).text, "3456");
  // JSON has no NaN: the host gets null, which means left out. The CLI refuses such text itself (cli-numbers.test.ts).
  const page = await send("exec.run.logs", logs({ stream: "stdout", byteOffset: NaN, maxBytes: NaN }), meta);
  assert.equal(page.text, LOG);
});

test("exec.run.cancel: only the attempt that was named", async t => {
  if (probeSandbox().driver === "none") return t.skip("no OS sandbox on this host");
  const { root, projectId, meta, check, send, settled } = await runHost(t);
  fs.writeFileSync(path.join(root, "sleep.py"), "import time\ntime.sleep(60)\n");
  const start = (attemptId: string) =>
    send("exec.run.start", { spec: { attemptId, requestId: attemptId, entrypointPath: "sleep.py" } }, meta);
  const lifecycle = async (attemptId: string) => (await send("exec.run.status", { attemptId }, meta)).lifecycle;
  await start("5");
  await start("run");
  await check("exec.run.cancel", [
    ["no attempt", {}, meta, "INVALID_REQUEST"],
    ["params that are not an object", "x", meta, "INVALID_REQUEST"],
    ["attempt of another type", { attemptId: 5 }, meta, "INVALID_REQUEST"],
    ["attempt in an array", { attemptId: ["run"] }, meta, "INVALID_REQUEST"],
    ["unknown attempt", { attemptId: "zz" }, meta, "ATTEMPT_NOT_FOUND"],
    ["blank around", { attemptId: " run" }, meta, "ATTEMPT_NOT_FOUND"],
    ["an ended attempt", { attemptId: "old" }, meta, "ok"],
    ...projectRows({ attemptId: "run" }),
  ]);
  assert.equal(await lifecycle("5"), "running");
  assert.equal(await lifecycle("run"), "running");
  await check("exec.run.cancel", [["as the CLI sends it", { attemptId: "run" }, meta, "ok"]]);
  assert.equal(await lifecycle("run"), "cancelled");
  assert.equal(await lifecycle("5"), "running");
  const cancelled = await send("exec.run.cancel", { projectId, attemptId: "5", later: 1 });
  assert.equal(cancelled.lifecycle, "cancelled");
  await settled();
});
