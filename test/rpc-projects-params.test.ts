// @story US-083, US-113
// The params of the inbox, `project.*`, `journal.*`, `host.sample.open`, `jobs.*`, `workspace.*`, `terminal.*` and
// `stream.*` (R3, #63): what the window, the CLI and the tests send, and odd input. A row is one request and its outcome,
// "ok" or the failure code; where a method starts something, the row says what that gets instead. What these methods do
// and the order of their events is in host-projects.test.ts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HandlerClient, ProjectRuntime } from "../apps/server/src/handlers/shared.ts";
import { HostClient } from "../apps/server/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";
import { TerminalManager } from "../apps/server/src/terminal.ts";
import type { ServiceError } from "../packages/contracts/src/index.ts";
import { ScienceWorkerClient } from "../packages/science/src/index.ts";
import { LogJobs } from "../src/jobs.ts";
import { rpcHost, seedResults, type Row } from "./rpc-fixture.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

/** A host with results R0 to R6. `rows` adds the project to its requests. */
async function fixture(t: TestContext) {
  const host = await rpcHost(t, seedResults);
  const hostDir = path.join(host.base, "host");
  const meta = { projectId: host.projectId };
  const rows = (method: string, list: [label: string, params: unknown, outcome: string][]) =>
    host.check(
      method,
      list.map(([label, params, outcome]): Row => [label, params, meta, outcome]),
    );
  /** The code and the message of a request that must fail. */
  const refused = (method: string, params: unknown, requestMeta = meta) =>
    host.send(method, params, requestMeta).then(
      () => assert.fail(`${method} must fail`),
      (err: ServiceError) => [err.failure.code, err.failure.message],
    );
  const { projects, clients } = host.server as unknown as {
    projects: Map<string, ProjectRuntime>;
    clients: Set<Pick<HandlerClient, "cleanups">>;
  };
  const runtime = projects.get(host.projectId)!;
  /** What the host keeps to end the subscriptions of all clients. */
  const cleanups = () => [...clients].reduce((sum, client) => sum + client.cleanups.size, 0);
  return { ...host, hostDir, meta, rows, refused, runtime, cleanups };
}

/** A WebSocket client, like the window. Its `send` skips the types of the methods. */
async function webClient(t: TestContext, hostDir: string) {
  const { client } = await HostClient.connect({ hostDir, transport: "ws" });
  t.after(() => client.close());
  const send = (method: string, params: unknown, meta?: { projectId: string }): Promise<RpcResult> =>
    client.requestByName<RpcResult>(method, params as Record<string, unknown>, meta);
  return { client, send };
}

/** What a client may send to a method without params of its own. */
const noParams: [string, unknown, string][] = [
  ["empty params (web, CLI)", {}, "ok"],
  ["no params (web, CLI)", undefined, "ok"],
  ["null params", null, "ok"],
  ["unknown fields", { later: 1, requestId: 5 }, "ok"],
  ["params that are not an object", "x", "INVALID_REQUEST"],
];

test("methods without params of their own", async t => {
  const { rows } = await fixture(t);
  for (const method of [
    "host.inbox.list",
    "host.inbox.subscribe",
    "project.inspect",
    "project.notebook",
    "journal.verify",
    "exec.sandbox.probe",
    "jobs.status",
    "workspace.git.status",
    "terminal.list",
  ])
    await rows(method, noParams);
});

test("journal.receipt: the receipt that the client asked for, whatever request ID its own request has", async t => {
  const { root, hostDir, projectId, send, meta, refused, check, runtime } = await fixture(t);
  for (const [requestId, attempt] of [
    ["decision-1", "R1"],
    ["decision-2", "R2"],
  ])
    runtime.project.commit({
      requestId,
      type: "Rejected",
      data: { attempt, expectedTarget: runtime.project.target, expectedAccepted: null, reason: "Wrong" },
    });
  const candidate = async (params: object, requestMeta: object) =>
    (await send("journal.receipt", params, requestMeta))?.candidate;
  const requestId = "decision-1";
  assert.equal(await candidate({ requestId }, meta), "R1", "the window and `adept receipt`");
  assert.equal(await candidate({ requestId, projectId }, {}), "R1", "the project in the params");
  // `adept data` and some panels of the window give every request an ID of its own, in meta.
  assert.equal(await candidate({ requestId }, { ...meta, requestId: "random" }), "R1");
  assert.equal(await candidate({ requestId }, { ...meta, requestId: "decision-2" }), "R1");
  assert.equal(await candidate({ requestId: "none" }, { ...meta, requestId }), undefined);
  for (const params of [{}, { requestId: null }, { requestId: " " }, { requestId: 5 }, { requestId: "x".repeat(513) }])
    assert.deepEqual(await refused("journal.receipt", params, { ...meta, requestId } as typeof meta), [
      "INVALID_REQUEST",
      "Missing request ID",
    ]);
  await check("journal.receipt", [
    ["an odd request ID in meta", { requestId }, { ...meta, requestId: { q: 1 } }, "ok"],
    ["unknown fields", { requestId, later: 1 }, meta, "ok"],
    ["a closed project", { requestId }, { projectId: "closed" }, "PROJECT_NOT_OPEN"],
    ["a closed project and no request ID", {}, { projectId: "closed" }, "PROJECT_NOT_OPEN"],
  ]);

  // Without blocking this process: the host lives in it.
  const env = { ...process.env, ADEPT_HOST_DIR: hostDir };
  const cli = (...args: string[]) =>
    new Promise<{ candidate: string }>((resolve, reject) => {
      const options = { env, timeout: 60_000, windowsHide: true };
      execFile(process.execPath, [CLI, ...args], options, (err, out) => (err ? reject(err) : resolve(JSON.parse(out))));
    });
  assert.equal((await cli("receipt", root, "decision-2")).candidate, "R2");
  assert.equal((await cli("data", root, "journal.receipt", '{"requestId":"decision-2"}')).candidate, "R2");
});

test("journal.subscribe: where it starts, and the snapshot", async t => {
  const { send, meta, runtime, cleanups, rows } = await fixture(t);
  const { length } = runtime.project.events;
  /** How many events come, and whether the snapshot does; or the failure code. */
  const answer = (params: unknown) =>
    send("journal.subscribe", params, meta).then(
      ({ events, snapshot }) => [events.length, Boolean(snapshot)],
      (err: ServiceError) => err.failure.code,
    );
  for (const [params, expected] of [
    [{ afterSequence: 0, includeSnapshot: true }, [length, true]],
    [{ afterSequence: length, includeSnapshot: true }, [0, true]],
    [{ afterSequence: 3 }, [length - 3, false]],
    [undefined, [length, false]],
    [null, [length, false]],
    // JSON has no NaN and no Infinity: both come as null.
    [{ afterSequence: null, includeSnapshot: null, later: 1 }, [length, false]],
    [{ includeSnapshot: false }, [length, false]],
    [{ afterSequence: "3" }, "INVALID_REQUEST"],
    [{ afterSequence: "abc" }, "INVALID_REQUEST"],
    [{ afterSequence: true }, "INVALID_REQUEST"],
    [{ afterSequence: [3] }, "INVALID_REQUEST"],
    [{ includeSnapshot: 1 }, "INVALID_REQUEST"],
    [{ includeSnapshot: "false" }, "INVALID_REQUEST"],
    ["x", "INVALID_REQUEST"],
  ] as [unknown, unknown][]) {
    const before = [runtime.journalSubs.size, cleanups()];
    const actual = await answer(params);
    assert.deepEqual(actual, expected, JSON.stringify(params));
    const more = typeof actual === "string" ? 0 : 1;
    assert.deepEqual([runtime.journalSubs.size, cleanups()], [before[0] + more, before[1] + more]);
  }
  await rows("journal.subscribe", [
    ["behind the end", { afterSequence: length + 1 }, "INVALID_REQUEST"],
    ["negative", { afterSequence: -1 }, "INVALID_REQUEST"],
    ["not whole", { afterSequence: 1.5 }, "INVALID_REQUEST"],
  ]);
});

test("*.unsubscribe: which stream, by streamId or subscriptionId", async t => {
  const { send, outcome, cleanups } = await fixture(t);
  for (const method of [
    "journal.unsubscribe",
    "harness.events.unsubscribe",
    "harness.wire.unsubscribe",
    "terminal.unsubscribe",
    "stream.unsubscribe",
  ]) {
    const { streamId } = await send("host.inbox.subscribe", {});
    for (const [params, meta] of [
      [undefined, undefined],
      [null, undefined],
      [{}, undefined],
      [{ streamId: null, subscriptionId: null }, undefined],
      [{ streamId: "" }, undefined],
      [{ streamId: "none", subscriptionId: streamId }, undefined],
      [{ streamId: "none", later: 1, projectId: 5 }, { projectId: "closed" }],
    ] as [unknown, { projectId: string } | undefined][])
      assert.deepEqual(await send(method, params, meta), { unsubscribed: false }, JSON.stringify(params));
    assert.equal(cleanups(), 1);
    for (const params of ["x", { streamId: 5 }, { subscriptionId: {} }])
      assert.equal(await outcome(method, params), "INVALID_REQUEST", JSON.stringify(params));
    assert.equal(cleanups(), 1);
    assert.deepEqual(await send(method, { streamId: "", subscriptionId: streamId }), { unsubscribed: true });
    assert.equal(cleanups(), 0);
  }
});

test("project.export*, project.importDirectory: the paths", async t => {
  const { base, check, meta } = await fixture(t);
  const at = (name: string) => path.join(base, name);
  const none = undefined;
  await check("project.export", [
    ["CLI", { dest: at("a.json") }, meta, "ok"],
    ["unknown fields", { dest: at("b.json"), later: 1 }, meta, "ok"],
    ["a file that exists", { dest: at("a.json") }, meta, "SERVICE_ERROR"],
    ["no path", {}, meta, "INVALID_REQUEST"],
    ["null", { dest: null }, meta, "INVALID_REQUEST"],
    ["a path in a list", { dest: [at("c.json")] }, meta, "INVALID_REQUEST"],
    ["no path and a closed project", {}, { projectId: "closed" }, "PROJECT_NOT_OPEN"],
  ]);
  await check("project.exportDirectory", [
    ["CLI", { dest: at("copy") }, meta, "ok"],
    ["a folder that exists", { dest: at("copy") }, meta, "INVALID_REQUEST"],
    ["an empty path", { dest: "" }, meta, "INVALID_REQUEST"],
    ["no path", {}, meta, "INVALID_REQUEST"],
    ["a path in a list", { dest: [at("copy2")] }, meta, "INVALID_REQUEST"],
    ["no path and a closed project", {}, { projectId: "closed" }, "PROJECT_NOT_OPEN"],
  ]);
  await check("project.importDirectory", [
    ["CLI", { src: at("copy"), dest: at("back") }, none, "ok"],
    [
      "unknown fields, another project",
      { src: at("copy"), dest: at("back2"), later: 1 },
      { projectId: "closed" },
      "ok",
    ],
    ["a folder that exists", { src: at("copy"), dest: at("back") }, none, "INVALID_REQUEST"],
    ["no source", { dest: at("back3") }, none, "INVALID_REQUEST"],
    ["an empty source", { src: "", dest: at("back3") }, none, "INVALID_REQUEST"],
    ["no path", { src: at("copy") }, none, "INVALID_REQUEST"],
    ["an empty path", { src: at("copy"), dest: "" }, none, "INVALID_REQUEST"],
    ["a path in a list", { src: [at("copy")], dest: at("back3") }, none, "INVALID_REQUEST"],
  ]);
  assert.ok(!fs.existsSync(at("back3")));
});

test("host.sample.open and project.demo: the kind, the progress ID and the rerun", async t => {
  const { refused, rows, base, root, runtime } = await fixture(t);
  t.mock.method(ScienceWorkerClient.prototype, "solveOscillator", () => Promise.reject(new Error("No solver")));
  const sample = path.join(base, "host", "samples", "oscillator");
  const unsupported = "Unsupported sample project kind: ";
  const badId = "progressId must be 1-64 characters of [A-Za-z0-9_-]";
  for (const [params, message] of [
    [{ kind: "nope" }, unsupported + "nope"],
    [{ kind: "Oscillator" }, unsupported + "Oscillator"],
    [{ kind: "nope", progressId: "" }, unsupported + "nope"],
    [{ kind: "oscillator", progressId: "" }, badId],
    [{ kind: "oscillator", progressId: null }, badId],
    [{ kind: "oscillator", progressId: 5 }, badId],
    [{ kind: "oscillator", progressId: "x".repeat(65) }, badId],
    [{ kind: "", progressId: "a b" }, badId],
    [{ kind: 5, progressId: "a b" }, "kind must be a string"],
    [{ kind: ["gallery"] }, "kind must be a string"],
    [{ rerun: "no" }, "rerun must be a boolean"],
    ["x", "host.sample.open: params must be an object"],
  ] as [unknown, string][])
    assert.deepEqual(await refused("host.sample.open", params), ["INVALID_REQUEST", message], JSON.stringify(params));
  assert.ok(!fs.existsSync(sample), "nothing is opened");
  // The run that fails here shows that the oscillator was opened, and that it was asked to run.
  const noSolver = ["SERVICE_ERROR", "No solver"];
  for (const params of [
    { kind: "oscillator", progressId: "a-Z_9" },
    { kind: " oscillator " },
    { kind: null, rerun: null, later: 1 },
    { kind: "" },
    { kind: " " },
    {},
    undefined,
    null,
  ])
    assert.deepEqual(await refused("host.sample.open", params), noSolver, JSON.stringify(params));
  // The project of this test is no sample.
  await rows(
    "project.demo",
    noParams.map(([label, params]) => [label, params, "INVALID_REQUEST"]),
  );
  fs.writeFileSync(path.join(root, ".adept", "sample-project.json"), '{"kind":"oscillator","testFixture":true}');
  runtime.demoBusy = true;
  await rows("project.demo", [["a sample whose experiment is running", {}, "ATTEMPT_ACTIVE"]]);
  runtime.demoBusy = false;
});

/** What the methods of `target` get while the requests run: each mocked method answers with {}. */
function recorder<T extends object>(t: TestContext, target: T, names: (keyof T & string)[]) {
  const calls: unknown[][] = [];
  for (const name of names)
    t.mock.method(
      target,
      name as never,
      ((...args: unknown[]) => {
        // Without the fields that are undefined.
        calls.push(JSON.parse(JSON.stringify([name, ...args])));
        return {};
      }) as never,
    );
  return calls;
}

test("jobs.*: what the log jobs get", async t => {
  const { outcome, meta } = await fixture(t);
  const calls = recorder(t, LogJobs.prototype, ["start", "lines", "cancel"]);
  const jobId = "0f0e0d0c-0000-4000-8000-000000000000";
  for (const [method, params, expected] of [
    ["jobs.load", { count: 100000, delay: 10 }, ["start", 100000, 10]],
    ["jobs.load", {}, ["start", 100000, 5]],
    ["jobs.load", undefined, ["start", 100000, 5]],
    ["jobs.load", { count: null, delay: null, later: 1 }, ["start", 100000, 5]],
    ["jobs.load", { count: "10", delay: "0" }, ["start", 10, 0]],
    ["jobs.load", { count: 0, delay: -1 }, ["start", 0, -1]],
    ["jobs.load", { count: "abc" }, "INVALID_REQUEST"],
    ["jobs.load", { count: true }, "INVALID_REQUEST"],
    ["jobs.load", { delay: "" }, "INVALID_REQUEST"],
    ["jobs.load", "x", "INVALID_REQUEST"],
    ["jobs.lines", { jobId, from: 0, limit: 2000 }, ["lines", jobId, 0, 2000]],
    ["jobs.lines", { jobId }, ["lines", jobId, 0, 2000]],
    // Older CLIs sent NaN, so null, for a cursor that is no number.
    ["jobs.lines", { jobId, from: null, limit: null }, ["lines", jobId, 0, 2000]],
    ["jobs.lines", { jobId, from: "10", limit: "5" }, ["lines", jobId, 10, 5]],
    ["jobs.lines", { jobId, from: "abc" }, "INVALID_REQUEST"],
    ["jobs.lines", { jobId, limit: [5] }, "INVALID_REQUEST"],
    ["jobs.lines", { jobId: "none" }, ["lines", "none", 0, 2000]],
    ["jobs.lines", {}, "INVALID_REQUEST"],
    ["jobs.lines", { jobId: [jobId] }, "INVALID_REQUEST"],
    ["jobs.cancel", { jobId, later: 1 }, ["cancel", jobId]],
    ["jobs.cancel", { jobId: "none" }, ["cancel", "none"]],
    ["jobs.cancel", {}, "INVALID_REQUEST"],
    ["jobs.cancel", { jobId: null }, "INVALID_REQUEST"],
    ["jobs.cancel", { jobId: 5 }, "INVALID_REQUEST"],
  ] as [string, unknown, unknown[] | string][]) {
    calls.length = 0;
    const code = await outcome(method, params, meta);
    const label = `${method} ${JSON.stringify(params)}`;
    if (typeof expected === "string") assert.deepEqual([code, calls], [expected, []], label);
    else assert.deepEqual([code, calls], ["ok", [expected]], label);
  }
});

test("jobs.*: a workload, a cursor or a job outside the limits", async t => {
  const { rows } = await fixture(t);
  const jobId = "0f0e0d0c-0000-4000-8000-000000000000";
  await rows("jobs.load", [
    ["no lines", { count: 0 }, "SERVICE_ERROR"],
    ["too many lines", { count: 100001 }, "SERVICE_ERROR"],
    ["half a line", { count: 1.5 }, "SERVICE_ERROR"],
    ["a long delay", { delay: 101 }, "SERVICE_ERROR"],
  ]);
  await rows("jobs.lines", [
    ["CLI, no job ID", { jobId: "job", from: 0, limit: 2000 }, "SERVICE_ERROR"],
    ["negative", { jobId, from: -1 }, "SERVICE_ERROR"],
    ["a long page", { jobId, limit: 5001 }, "SERVICE_ERROR"],
    ["an unknown job", { jobId }, "SERVICE_ERROR"],
  ]);
  await rows("jobs.cancel", [["an unknown job", { jobId }, "SERVICE_ERROR"]]);
});

test("workspace.*: which folder or file, and none outside the project", async t => {
  const { base, root, send, meta, refused, rows } = await fixture(t);
  fs.mkdirSync(path.join(root, "sub"));
  fs.writeFileSync(path.join(root, "a.txt"), "A");
  fs.writeFileSync(path.join(root, "5"), "five");
  fs.writeFileSync(path.join(root, "sub", "b.txt"), "B");
  fs.mkdirSync(path.join(base, "outside"));
  fs.writeFileSync(path.join(base, "outside", "secret.txt"), "S");
  fs.symlinkSync(path.join(base, "outside"), path.join(root, "link"), "junction");
  const paths = async (params: unknown) =>
    (await send("workspace.files.list", params, meta)).files
      .map((f: { path: string }) => f.path)
      .filter((p: string) => !p.startsWith(".adept"));
  const all = ["sub", "sub/b.txt", "5", "a.txt"];
  for (const [params, expected] of [
    [{}, all],
    [undefined, all],
    [{ dir: null, later: 1 }, all],
    [{ dir: "" }, all],
    [{ dir: "/" }, all],
    [{ dir: "sub" }, ["sub/b.txt"]],
    [{ dir: "none" }, []],
  ] as [unknown, string[]][])
    assert.deepEqual(await paths(params), expected, JSON.stringify(params));
  await rows("workspace.files.list", [
    ["outside", { dir: "../outside" }, "INVALID_REQUEST"],
    ["behind a link", { dir: "link" }, "INVALID_REQUEST"],
    ["a file", { dir: "a.txt" }, "INVALID_REQUEST"],
    ["a folder that is not a text", { dir: 5 }, "INVALID_REQUEST"],
    ["a folder in a list", { dir: ["sub"] }, "INVALID_REQUEST"],
    ["params that are not an object", "x", "INVALID_REQUEST"],
  ]);

  for (const [params, expected] of [
    [{ path: "a.txt" }, "A"],
    [{ path: "sub\\b.txt", later: 1 }, "B"],
    [{ path: "/a.txt" }, "A"],
    [{ path: "5" }, "five"],
  ] as [object, string][])
    assert.equal((await send("workspace.files.read", params, meta)).content, expected, JSON.stringify(params));
  for (const [params, message] of [
    [{ path: "../outside/secret.txt" }, "Path escapes project root: ../outside/secret.txt"],
    [{ path: "link/secret.txt" }, "Symlink escapes project root: link/secret.txt"],
    [{ path: "link/none/new.txt" }, "Symlink escapes project root: link/none/new.txt"],
    [{ path: "none.txt" }, "File not found: none.txt"],
    [{ path: "sub" }, "File not found: sub"],
    [{ path: " " }, "File path is required"],
    [{ path: "" }, "File path is required"],
    [{ path: null }, "File path is required"],
    [{ path: 5 }, "File path is required"],
    [{ path: ["a.txt"] }, "File path is required"],
    [{}, "File path is required"],
    [undefined, "File path is required"],
  ] as [unknown, string][])
    assert.deepEqual(
      await refused("workspace.files.read", params),
      ["INVALID_REQUEST", message],
      JSON.stringify(params),
    );

  // No git repository: nothing depends on the path, but the request is accepted.
  await rows("workspace.diff.turn", [
    ...noParams,
    ["a path", { path: "a.txt" }, "ok"],
    ["no path", { path: null }, "ok"],
    ["an empty path", { path: "" }, "ok"],
    ["a path that is not a text", { path: 5 }, "INVALID_REQUEST"],
  ]);
});

test("terminal.*: what the terminals get", async t => {
  const { outcome, meta } = await fixture(t);
  const calls = recorder(t, TerminalManager.prototype, ["open", "input", "resize", "close"]);
  const terminalId = "t1";
  for (const [method, params, expected] of [
    ["terminal.open", { cols: 100, rows: 24 }, ["open", { cols: 100, rows: 24 }]],
    // Older windows.
    ["terminal.open", {}, ["open", {}]],
    ["terminal.open", undefined, ["open", {}]],
    ["terminal.open", { cwd: "x", cols: 1.5, later: 1 }, ["open", { cwd: "x", cols: 1.5 }]],
    ["terminal.open", { cwd: null, cols: null, rows: null }, ["open", {}]],
    ["terminal.open", { cwd: "" }, ["open", { cwd: "" }]],
    ["terminal.open", { cwd: 5 }, "INVALID_REQUEST"],
    ["terminal.open", { cols: "100" }, "INVALID_REQUEST"],
    ["terminal.open", { rows: "24" }, "INVALID_REQUEST"],
    ["terminal.open", "x", "INVALID_REQUEST"],
    ["terminal.input", { terminalId, data: "ls\r" }, ["input", terminalId, "ls\r"]],
    ["terminal.input", { terminalId, data: "\u0003", later: 1 }, ["input", terminalId, "\u0003"]],
    ["terminal.input", { terminalId, data: "" }, ["input", terminalId, ""]],
    ["terminal.input", { terminalId, data: " " }, ["input", terminalId, " "]],
    ["terminal.input", { terminalId }, "INVALID_REQUEST"],
    ["terminal.input", { terminalId, data: null }, "INVALID_REQUEST"],
    ["terminal.input", { terminalId, data: 5 }, "INVALID_REQUEST"],
    ["terminal.input", { terminalId, data: ["ls"] }, "INVALID_REQUEST"],
    ["terminal.input", { terminalId: [terminalId], data: "ls" }, "INVALID_REQUEST"],
    ["terminal.input", { terminalId, data: { a: 1 } }, "INVALID_REQUEST"],
    ["terminal.resize", { terminalId, cols: 120, rows: 36 }, ["resize", terminalId, 120, 36]],
    ["terminal.resize", { terminalId, later: 1 }, ["resize", terminalId, 80, 24]],
    ["terminal.resize", { terminalId, cols: null, rows: null }, ["resize", terminalId, 80, 24]],
    ["terminal.resize", { terminalId, cols: "120", rows: "36" }, ["resize", terminalId, 120, 36]],
    ["terminal.resize", { terminalId, cols: -1, rows: 1e9 }, ["resize", terminalId, -1, 1e9]],
    ["terminal.resize", { terminalId, cols: "wide" }, "INVALID_REQUEST"],
    ["terminal.resize", { terminalId, rows: true }, "INVALID_REQUEST"],
    ["terminal.close", { terminalId, later: 1 }, ["close", terminalId]],
    ["terminal.close", { terminalId: "" }, ["close", ""]],
    ["terminal.close", {}, "INVALID_REQUEST"],
    ["terminal.close", { terminalId: [terminalId] }, "INVALID_REQUEST"],
  ] as [string, unknown, unknown[] | string][]) {
    calls.length = 0;
    const code = await outcome(method, params, meta);
    const label = `${method} ${JSON.stringify(params)}`;
    if (typeof expected === "string") assert.deepEqual([code, calls], [expected, []], label);
    else assert.deepEqual([code, calls], ["ok", [expected]], label);
  }
});

test("terminal.open: the folder is an existing one inside the project", async t => {
  const { base, root, send, meta, refused, runtime } = await fixture(t);
  const pty = createRequire(import.meta.url)("node-pty") as { spawn: (...args: unknown[]) => unknown };
  const nothing = { dispose: () => {} };
  const spawned = t.mock.method(pty, "spawn", () => ({
    pid: 0,
    onData: () => nothing,
    onExit: () => nothing,
    kill: () => {},
  }));
  const outside = path.join(base, "outside");
  const link = (to: string, name: string) =>
    fs.symlinkSync(to, path.join(root, name), process.platform === "win32" ? "junction" : "dir");
  fs.mkdirSync(outside);
  // A name that starts like the project folder is still outside.
  fs.mkdirSync(root + "-2");
  fs.mkdirSync(path.join(root, "sub", "deep"), { recursive: true });
  fs.writeFileSync(path.join(root, "file.txt"), "");
  link(outside, "out-link");
  link(path.join(root, "sub"), "in-link");

  /** Where the shell starts, by the call of node-pty and by the answer. */
  const folders = async (params: object) => {
    const { cwd } = await send("terminal.open", params, meta);
    assert.equal((spawned.mock.calls.at(-1)!.arguments[2] as { cwd: string }).cwd, cwd);
    return cwd;
  };
  for (const params of [{}, { cwd: "" }, { cwd: null }]) assert.equal(await folders(params), runtime.root);
  const real = fs.realpathSync(root);
  for (const [cwd, expected] of [
    [root, real],
    [".", real],
    [path.join(root, "sub"), path.join(real, "sub")],
    ["sub", path.join(real, "sub")],
    ["sub/../sub/deep/", path.join(real, "sub", "deep")],
    ["in-link", path.join(real, "sub")],
    [path.join(root, "in-link", "deep"), path.join(real, "sub", "deep")],
  ])
    assert.equal(await folders({ cwd }), expected, cwd);

  const opened = spawned.mock.callCount();
  const { root: volume } = path.parse(root);
  for (const [cwd, reason] of [
    [outside, "Folder escapes project root"],
    [root + "-2", "Folder escapes project root"],
    ["..", "Folder escapes project root"],
    ["../outside", "Folder escapes project root"],
    [volume, "Folder escapes project root"],
    ["/", "Folder escapes project root"],
    ["out-link", "Folder escapes project root"],
    [path.join(root, "out-link"), "Folder escapes project root"],
    ["none", "Folder not found"],
    [" ", "Folder not found"],
    ["sub\0", "Folder not found"],
    [path.join(root, "none"), "Folder not found"],
    ["file.txt", "Not a directory"],
    // A folder in the working directory of the host.
    ["apps", "Folder not found"],
  ])
    assert.deepEqual(await refused("terminal.open", { cwd }), ["INVALID_REQUEST", `${reason}: ${cwd}`], cwd);
  assert.equal(spawned.mock.callCount(), opened, "a refused request starts no shell");
});

test("terminal.*: a terminal that is not there", async t => {
  const { rows, refused, runtime, cleanups } = await fixture(t);
  for (const method of ["terminal.input", "terminal.resize", "terminal.subscribe"])
    assert.deepEqual(await refused(method, { terminalId: "none", data: "" }), [
      "INVALID_REQUEST",
      "Unknown terminal: none",
    ]);
  assert.deepEqual([runtime.terminalSubs.size, cleanups()], [0, 0], "a refused subscription leaves nothing");
  assert.deepEqual(await refused("terminal.input", { terminalId: "", data: "" }), [
    "INVALID_REQUEST",
    "Unknown terminal: ",
  ]);
  await rows("terminal.close", [["an unknown terminal", { terminalId: "none" }, "ok"]]);
});

test("terminal.subscribe and stream.subscribe: which events come, and nothing stays of them", async t => {
  const { hostDir, meta, runtime, cleanups, send, outcome } = await fixture(t);
  const web = await webClient(t, hostDir);
  const seen: [string, unknown][] = [];
  web.client.onAnyEvent(({ streamId, topic, payload }) =>
    seen.push([streamId, topic === "stream.chunk" ? (payload as { data: string }).data : payload]),
  );
  t.mock.method(runtime.terminals, "getBuffer", (terminalId: string) => ({ buffer: terminalId, seq: 7 }));
  const chunk = (terminalId: string) => ({ terminalId, seq: 8, data: "x" });
  const emit = (terminalId: string) => {
    for (const listener of runtime.terminalSubs.values()) listener(chunk(terminalId) as never);
  };
  for (const [params, initial, events] of [
    [{ terminalId: "t1", later: 1 }, { buffer: "t1", seq: 7 }, [chunk("t1")]],
    // Older windows: all terminals of the project.
    [{}, { buffer: "", seq: 0 }, [chunk("t1"), chunk("t2")]],
    [{ terminalId: null }, { buffer: "", seq: 0 }, [chunk("t1"), chunk("t2")]],
    [{ terminalId: "" }, { buffer: "", seq: 0 }, [chunk("t1"), chunk("t2")]],
  ] as [unknown, object, unknown[]][]) {
    seen.length = 0;
    const { streamId, ...answer } = await web.send("terminal.subscribe", params, meta);
    assert.deepEqual(answer, initial, JSON.stringify(params));
    emit("t1");
    emit("t2");
    await web.send("host.ping", {});
    assert.deepEqual(
      seen,
      events.map(event => [streamId, event]),
      JSON.stringify(params),
    );
    await web.send("terminal.unsubscribe", { streamId });
    assert.deepEqual([runtime.terminalSubs.size, cleanups()], [0, 0]);
  }

  for (const params of [{ terminalId: 5 }, { terminalId: ["t1"] }])
    assert.equal(await outcome("terminal.subscribe", params, meta), "INVALID_REQUEST");
  assert.deepEqual([runtime.terminalSubs.size, cleanups()], [0, 0]);

  // `stream.*`: older hosts kept the raw messages of an agent under `wire-` and the ID of the session.
  const id = "wire-s1";
  runtime.streams.append(id, "abc");
  const { subscriptionId, ...first } = await web.send("stream.subscribe", { streamId: id }, meta);
  assert.deepEqual(first, { streamId: id, data: "abc", totalBytes: 3 });
  seen.length = 0;
  runtime.streams.append(id, "def");
  runtime.streams.append("wire-s2", "no");
  for (let i = 0; i < 200 && seen.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(seen, [[subscriptionId, "def"]]);
  assert.deepEqual(await web.send("stream.unsubscribe", { streamId: subscriptionId }), { unsubscribed: true });

  const long = "x".repeat(70 * 1024);
  runtime.streams.append("long", long);
  /** How many characters come, or the failure code. */
  const read = (method: string, params: unknown) =>
    send(method, params, meta).then(
      ({ data }) => data.length,
      (err: ServiceError) => err.failure.code,
    );
  for (const [params, expected] of [
    [{ streamId: "long" }, 64 * 1024],
    [{ streamId: "long", maxChars: 2000, later: 1 }, 2000],
    [{ streamId: "long", maxChars: 5 }, 1024],
    [{ streamId: "long", maxChars: 1e9 }, long.length],
    [{ streamId: "long", maxChars: null }, 64 * 1024],
    [{ streamId: "long", maxChars: "2000" }, "INVALID_REQUEST"],
    [{ streamId: "none" }, 0],
    [{ streamId: " " }, 0],
    [{ streamId: ["long"] }, "INVALID_REQUEST"],
    [{ streamId: 5 }, "INVALID_REQUEST"],
    [{ streamId: "" }, "INVALID_REQUEST"],
    [{ streamId: null }, "INVALID_REQUEST"],
    [{}, "INVALID_REQUEST"],
    [undefined, "INVALID_REQUEST"],
  ] as [unknown, unknown][])
    for (const method of ["stream.read", "stream.subscribe"])
      assert.deepEqual(await read(method, params), expected, `${method} ${JSON.stringify(params)}`);
  const left = cleanups();
  assert.equal(await outcome("stream.subscribe", {}, meta), "INVALID_REQUEST");
  assert.equal(cleanups(), left, "a refused subscription leaves nothing");
});

test("a WebSocket client and a closed project are refused before the params are looked at", async t => {
  const { hostDir, check } = await fixture(t);
  const { send } = await webClient(t, hostDir);
  const overWs = (method: string, params: unknown) =>
    send(method, params, { projectId: "closed" }).then(
      () => ["ok"],
      (err: ServiceError) => [err.failure.code, err.failure.message],
    );
  const wrong = { dest: 5, src: 5, terminalId: {}, data: {}, streamId: {}, path: {}, jobId: {}, afterSequence: "x" };
  for (const method of ["project.export", "project.exportDirectory", "project.importDirectory"])
    for (const params of ["x", {}, wrong])
      assert.deepEqual(await overWs(method, params), ["UNAUTHORIZED", "Local only"], method);
  for (const method of [
    "project.inspect project.demo project.export project.exportDirectory journal.subscribe journal.receipt journal.verify",
    "exec.sandbox.probe jobs.load jobs.status jobs.lines jobs.cancel workspace.files.list workspace.files.read",
    "workspace.git.status workspace.diff.turn terminal.open terminal.list terminal.input terminal.resize terminal.close",
    "terminal.subscribe stream.read stream.subscribe",
  ].flatMap(names => names.split(" "))) {
    if (!method.startsWith("project.export"))
      for (const params of [{}, wrong]) assert.equal((await overWs(method, params))[0], "PROJECT_NOT_OPEN", method);
    await check(method, [
      ["a closed project", {}, { projectId: "closed" }, "PROJECT_NOT_OPEN"],
      ["a closed project and odd params", wrong, { projectId: "closed" }, "PROJECT_NOT_OPEN"],
      ["no project", wrong, undefined, "INVALID_REQUEST"],
    ]);
  }
});
