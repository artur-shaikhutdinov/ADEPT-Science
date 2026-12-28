// What `project.*`, `journal.*`, `host.inbox.*` and `host.sample.open` must keep while they move out of `host.ts` (R3, #63):
// which params they read, what they refuse and in which order, what they answer, and which frames their subscriptions
// send. The order of the first events of `host.config.subscribe` and the `harness.*` subscriptions is here too: it is the
// same for all. The rest of `host.projects.*` is in rpc-method-params.test.ts and host-project-registry.test.ts, the full run of each
// sample in sample-open-progress.test.ts. The test answers instead of Python, so the results do not depend on this computer.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HandlerClient, ProjectRuntime } from "../apps/server/src/handlers/shared.ts";
import { HostClient } from "../apps/server/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";
import {
  PROTOCOL_VERSION,
  provenance,
  ServiceError,
  type CellExecution,
  type RpcEvtFrame,
  type RpcResFrame,
} from "../packages/contracts/src/index.ts";
import { ScienceWorkerClient } from "../packages/science/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { rpcHost, seedPlans, seedResults, seedTurn, STEPS, type Meta } from "./rpc-fixture.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const MARKER = path.join(".adept", "sample-project.json");
const TEST_MARKER = JSON.stringify({ kind: "oscillator", testFixture: true });

async function projectHost(t: TestContext, seed: (project: Project) => void = seedResults) {
  const host = await rpcHost(t, seed);
  const meta = { projectId: host.projectId };
  const call = (method: string, params: object = {}) => host.send(method, params, meta);
  /** The code and the message of a request that must fail. */
  const refused = (method: string, params: object = {}, requestMeta: Meta | undefined = meta) =>
    host.send(method, params, requestMeta).then(
      () => assert.fail(`${method} must fail`),
      (err: ServiceError) => [err.failure.code, err.failure.message],
    );
  return { ...host, hostDir: path.join(host.base, "host"), meta, call, refused };
}

/** A second client that keeps every frame in the order in which it came: the answers and the events. */
async function rawClient(t: TestContext, hostDir: string) {
  const read = (name: string) => fs.readFileSync(path.join(hostDir, name), "utf8").trim();
  const socket = net.createConnection(read("endpoint"));
  t.after(() => socket.destroy());
  const frames: (RpcResFrame | RpcEvtFrame)[] = [];
  const waiting = new Set<() => void>();
  let rest = "";
  socket.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    frames.push(...lines.map(line => JSON.parse(line)));
    for (const check of waiting) check();
  });
  /** Waits until `count` frames have come. */
  const upTo = (count: number) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${frames.length} of ${count} frames came`)), 20_000);
      const check = () => {
        if (frames.length < count) return;
        clearTimeout(timer);
        waiting.delete(check);
        resolve();
      };
      waiting.add(check);
      check();
    });
  let id = 0;
  const request = (method: string, params: object = {}, meta?: Meta) =>
    new Promise<RpcResFrame>(resolve => {
      const own = `r${++id}`;
      const check = () => {
        const answer = frames.find(f => f.kind === "res" && f.id === own);
        if (!answer) return;
        waiting.delete(check);
        resolve(answer as RpcResFrame);
      };
      waiting.add(check);
      socket.write(JSON.stringify({ kind: "req", id: own, method, params, ...(meta ? { meta } : {}) }) + "\n");
    });
  /** The result of a request that must succeed. */
  const ok = async (method: string, params: object = {}, meta?: Meta) => {
    const answer = await request(method, params, meta);
    assert.ok(answer.ok, `${method}: ${JSON.stringify(answer)}`);
    return answer.result as RpcResult;
  };
  await ok("host.hello", { protocolVersion: PROTOCOL_VERSION, token: read("session.key") });
  /** Sends what `send` sends in one piece, so that the host reads the requests one right after the other. */
  const inOnePiece = <T>(send: () => T) => {
    socket.cork();
    const sent = send();
    socket.uncork();
    return sent;
  };
  return { frames, ok, upTo, inOnePiece };
}

/** Commits `count` more events, each with its own request ID. */
function commitClaims(project: Project, count: number) {
  const digest = project.json({ k: 1 });
  for (let i = 0; i < count; i++) {
    const n = project.events.length + 1;
    project.commit({
      requestId: `claim-${n}`,
      type: "GraphNodeUpserted",
      data: { id: `claim:${n}`, kind: "claim", label: `Claim ${n}`, digest },
    });
  }
}

/** Runs `during` inside the next `journal.subscribe`, right after the host has read the first page. */
function onFirstPage(t: TestContext, during: (project: Project) => void) {
  const { subscribe } = Project.prototype;
  const mock = t.mock.method(Project.prototype, "subscribe", function (this: Project, ...args: [unknown, number]) {
    const page = subscribe.apply(this, args);
    mock.mock.restore();
    during(this);
    return page;
  });
}

/** What the host keeps for its subscriptions. */
function hostState({ server, projectId }: Pick<Awaited<ReturnType<typeof projectHost>>, "server" | "projectId">) {
  const { projects, clients, inboxSubs, configSubs } = server as unknown as {
    projects: Map<string, Pick<ProjectRuntime, "journalSubs" | "harnessEventSubs" | "harnessWireSubs">>;
    clients: Set<Pick<HandlerClient, "cleanups" | "send"> & { close: () => void }>;
    inboxSubs: Map<string, unknown>;
    configSubs: Map<string, unknown>;
  };
  const { journalSubs, harnessEventSubs, harnessWireSubs } = projects.get(projectId)!;
  /** The listeners by the method that adds them. `journal.subscribe` has tests of its own. */
  const listeners = {
    "host.inbox.subscribe": inboxSubs,
    "host.config.subscribe": configSubs,
    "harness.events.subscribe": harnessEventSubs,
    "harness.wire.subscribe": harnessWireSubs,
  } as Record<string, Map<string, (event: unknown) => void>>;
  return { journalSubs, listeners, clients };
}

/** Runs `during` with the next listener of `subs`, right after the host has added it. */
function onListener(subs: Map<string, (event: unknown) => void>, during: (send: (n: number) => void) => void) {
  subs.set = (streamId, listener) => {
    Reflect.deleteProperty(subs, "set");
    subs.set(streamId, listener);
    // As the host does it: only to those that are still there.
    during(n => subs.get(streamId)?.([n]));
    return subs;
  };
}

/** Answers for Python: an oscillator run that passes its check, or fails it with the seeded unit error. */
function solver(t: TestContext, solve: () => Promise<unknown> = () => Promise.resolve()) {
  const runs: { stiffnessNm?: number; seedUnitError?: boolean }[] = [];
  t.mock.method(
    ScienceWorkerClient.prototype,
    "solveOscillator",
    async (...[input, before]: Parameters<ScienceWorkerClient["solveOscillator"]>) => {
      before?.({ python: "test", sympy: "", scipy: "", numpy: "", pint: "" });
      runs.push({ stiffnessNm: input.stiffnessNm, seedUnitError: input.seedUnitError });
      await solve();
      return {
        period: 3,
        analyticalPeriod: 3,
        samples: { t: [0, 1], x: [1, 0], v: [0, 0], reference: [1, 0], residual: [0, 0] },
        formulaLatex: "T",
        svg: "<svg/>",
        checks: [
          {
            name: "reference",
            engine: "ode",
            criterion: "absolute error",
            observed: 0,
            passed: !input.seedUnitError,
            blocking: true,
          },
        ],
      };
    },
  );
  return runs;
}

test("project.inspect, project.demo and project.export: an unhealthy project is refused first", async t => {
  const { base, call, refused, send, root } = await projectHost(t);
  const { summary } = await send("host.projects.open", { root });
  assert.deepEqual(await call("project.inspect"), summary);
  assert.deepEqual(await send("project.inspect", { projectId: root }), summary, "by root, from the params");

  t.mock.method(Project.prototype, "assertHealthy", () => {
    throw new ServiceError("CORRUPT_STORE", "Unhealthy");
  });
  // Without a sample marker and with a `dest` that exists: their own refusals come later.
  for (const method of ["project.inspect", "project.demo", "project.export"])
    assert.deepEqual(await refused(method, { dest: base }), ["CORRUPT_STORE", "Unhealthy"], method);
});

test("host.projects.open: a remembered project that is gone or replaced is unavailable at once", async t => {
  const { root, projectId, call, refused, send } = await projectHost(t);
  const available = async () => {
    const { recent } = await send("host.projects.list", {});
    return recent.map((r: { projectId: string; available: boolean }) => [r.projectId, r.available]);
  };
  await call("host.projects.close");
  fs.renameSync(root, root + "-moved");
  // The list was not asked since the close, so only the refused open can know it: the check of the host comes later.
  const reopen = { root, mustExist: true, expectedProjectId: projectId };
  assert.equal((await refused("host.projects.open", reopen, {}))[0], "PROJECT_NOT_FOUND");
  assert.deepEqual(await available(), [[projectId, false]]);

  fs.renameSync(root + "-moved", root);
  await send("host.projects.open", reopen);
  await call("host.projects.close");
  fs.rmSync(root, { recursive: true, maxRetries: 20, retryDelay: 60 });
  new Project(root).close();
  assert.equal((await refused("host.projects.open", reopen, {}))[0], "PROJECT_MISMATCH");
  assert.deepEqual(await available(), [[projectId, false]]);
});

test("project.export: writes one new file and answers with the path as it was sent", async t => {
  const { base, projectId, call, refused, journal } = await projectHost(t);
  for (const params of [{}, { dest: "" }, { dest: null }])
    assert.deepEqual(await refused("project.export", params), ["INVALID_REQUEST", "dest path is required"]);
  const dest = `${base}/archive.json`;
  assert.deepEqual(await call("project.export", { dest }), { exported: dest });
  const archive = JSON.parse(fs.readFileSync(path.join(base, "archive.json"), "utf8"));
  assert.deepEqual([archive.schema, archive.projectId], [2, projectId]);
  assert.deepEqual(archive.events, journal());
  assert.deepEqual(await refused("project.export", { dest }), ["SERVICE_ERROR", "Archive path already exists"]);
});

test("project.export: local only, refused before the project and the params are read, and the CLI still exports", async t => {
  const { base, root, hostDir, projectId, meta } = await projectHost(t);
  const { client: ws } = await HostClient.connect({ hostDir, transport: "ws" });
  t.after(() => ws.close());
  const dest = path.join(base, "archive.json");
  const before = fs.readdirSync(base);
  const requests: [params: { dest?: string }, meta: { projectId: string }][] = [
    [{ dest }, meta],
    [{}, meta],
    [{ dest }, { projectId: "closed" }],
  ];
  for (const [params, requestMeta] of requests)
    await assert.rejects(ws.requestByName<unknown>("project.export", params, requestMeta), (err: ServiceError) => {
      assert.deepEqual([err.failure.code, err.failure.message], ["UNAUTHORIZED", "Local only"]);
      return true;
    });
  assert.deepEqual(fs.readdirSync(base), before, "nothing is written");

  // Without blocking this process: the host lives in it.
  const env = { ...process.env, ADEPT_HOST_DIR: hostDir };
  const stdout = await new Promise<string>((resolve, reject) => {
    const options = { env, timeout: 60_000, windowsHide: true };
    execFile(process.execPath, [CLI, "export", root, dest], options, (err, out) => (err ? reject(err) : resolve(out)));
  });
  assert.deepEqual(JSON.parse(stdout), { exported: dest });
  assert.equal(JSON.parse(fs.readFileSync(dest, "utf8")).projectId, projectId);
});

test("project.exportDirectory and project.importDirectory: local only, and a copy with the same journal", async t => {
  const { base, hostDir, projectId, meta, call, refused, send, journal } = await projectHost(t);
  const { client: ws } = await HostClient.connect({ hostDir, transport: "ws" });
  t.after(() => ws.close());
  const src = path.join(base, "transfer");
  const dest = path.join(base, "restored");
  for (const method of ["project.exportDirectory", "project.importDirectory"])
    await assert.rejects(ws.requestByName<unknown>(method, { src, dest }, meta), (err: ServiceError) => {
      assert.deepEqual([err.failure.code, err.failure.message], ["UNAUTHORIZED", "Local only"], method);
      return true;
    });
  assert.ok(!fs.existsSync(src) && !fs.existsSync(dest));

  // The export takes the source from the project, never from the params.
  assert.deepEqual(await call("project.exportDirectory", { src: "ignored", dest: src }), { dest: src });
  assert.deepEqual(await refused("project.exportDirectory", { dest: src }), [
    "INVALID_REQUEST",
    "New directory required",
  ]);
  assert.deepEqual(await send("project.importDirectory", { src, dest }, { projectId: "closed" }), { dest });
  const copy = new Project(dest);
  const copied = { projectId: copy.projectId, events: copy.events };
  copy.close();
  assert.deepEqual(copied, { projectId, events: journal() });
});

test("project.export* and project.importDirectory: the CLI takes paths from the folder of the user", async t => {
  const { base, root, hostDir, projectId } = await projectHost(t);
  const home = path.join(base, "home");
  fs.mkdirSync(home);
  // Without blocking this process: the host lives in it, and has another working directory.
  const cli = (...args: string[]) =>
    new Promise<unknown>((resolve, reject) => {
      const options = {
        cwd: home,
        env: { ...process.env, ADEPT_HOST_DIR: hostDir },
        timeout: 60_000,
        windowsHide: true,
      };
      execFile(process.execPath, [CLI, ...args], options, (err, out) => (err ? reject(err) : resolve(JSON.parse(out))));
    });
  // The CLI sees the real path of its folder, which differs from `home` where the temporary folder is a link (macOS).
  const at = (name: string) => path.join(fs.realpathSync(home), name);
  assert.deepEqual(await cli("export", root, "archive.json"), { exported: at("archive.json") });
  assert.deepEqual(await cli("export-dir", root, "./copy"), { dest: at("copy") });
  assert.deepEqual(await cli("import-dir", "copy", path.join("..", "home", "back")), { dest: at("back") });
  const names = ["archive.json", "back", "copy"];
  if (process.platform === "win32") {
    // A drive without a slash means its current folder.
    const drive = path.parse(home).root.slice(0, 2);
    assert.deepEqual(await cli("export", root, `${drive}drive.json`), { exported: at("drive.json") });
    names.push("drive.json");
  }
  assert.deepEqual(fs.readdirSync(home).sort(), names);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "archive.json"), "utf8")).projectId, projectId);
});

test("project.export* and project.importDirectory: a path that depends on the working directory of the host is refused", async t => {
  const { base, call, refused } = await projectHost(t);
  const copy = path.join(base, "copy");
  const dest = path.join(base, "new");
  await call("project.exportDirectory", { dest: copy });
  const before = fs.readdirSync(base).sort();
  // Each names a file that is not there, or could be there, in the working directory or on the drive of this process.
  const { root: drive } = path.parse(process.cwd());
  const name = "adept-relative-path";
  const byDrive = [drive.slice(0, 2) + name, "\\" + name, "/" + name];
  const relative = [
    name,
    "./" + name,
    "../" + name,
    ".",
    ...(process.platform === "win32" ? byDrive : ["C:\\" + name]),
  ];
  const rule = process.platform === "win32" ? "an absolute path with a drive or a network share" : "an absolute path";
  for (const value of relative) {
    const refusal = (field: string) => ["INVALID_REQUEST", `${field} must be ${rule}`];
    assert.deepEqual(await refused("project.export", { dest: value }), refusal("dest path"), value);
    assert.deepEqual(await refused("project.exportDirectory", { dest: value }), refusal("dest path"), value);
    assert.deepEqual(await refused("project.importDirectory", { src: copy, dest: value }), refusal("dest path"), value);
    assert.deepEqual(await refused("project.importDirectory", { src: value, dest }), refusal("src path"), value);
    // The folder of the project and the volume may hold a file with such a name only if this test wrote it.
    if (value !== ".") assert.equal(fs.existsSync(value), false, value);
  }
  assert.deepEqual(fs.readdirSync(base).sort(), before);
});

test("project.notebook: the trace that ships with the app, without a project and from any working directory", async t => {
  const { base, send } = await projectHost(t);
  const file = path.join(import.meta.dirname, "../fixtures/notebook.json");
  const trace: CellExecution[] = JSON.parse(fs.readFileSync(file, "utf8"));
  // The host also looks in its working directory, which would hide a path that is wrong everywhere else.
  t.mock.method(process, "cwd", () => base);
  assert.deepEqual(
    await send("project.notebook", {}),
    JSON.parse(JSON.stringify(trace.map(e => ({ id: e.executionId, ...provenance(trace, e.executionId) })))),
  );
});

test("project.demo: only a marked sample, one at a time, and the runs in their order", async t => {
  const { root, call, refused, journal } = await projectHost(t, () => {});
  const noSample = [
    "INVALID_REQUEST",
    "Sample demo cannot write into a non-sample research project; use host.sample.open instead",
  ];
  const marker = path.join(root, MARKER);
  assert.deepEqual(await refused("project.demo"), noSample);
  for (const text of ["{", "null", '{"kind":"oscillator"}', '{"kind":"gallery","managedByHost":true}']) {
    fs.writeFileSync(marker, text);
    assert.deepEqual(await refused("project.demo"), noSample, text);
  }
  assert.equal(journal().length, 0);

  fs.writeFileSync(marker, TEST_MARKER);
  let started = () => {};
  let finish = () => {};
  const running = new Promise<void>(resolve => (started = resolve));
  const gate = new Promise<void>(resolve => (finish = resolve));
  const runs = solver(t, () => {
    started();
    return gate;
  });
  const first = call("project.demo");
  await running;
  assert.deepEqual(await refused("project.demo"), ["ATTEMPT_ACTIVE", "An experiment is already running"]);
  assert.equal((await refused("host.projects.close"))[0], "ATTEMPT_ACTIVE");
  finish();
  const summary = await first;
  assert.deepEqual(summary, await call("project.inspect"));
  assert.equal(summary.accepted, "R1");
  assert.deepEqual(runs, [
    { stiffnessNm: 4, seedUnitError: false },
    { stiffnessNm: 4, seedUnitError: true },
    { stiffnessNm: 9, seedUnitError: false },
  ]);
  assert.deepEqual(
    journal()
      .map(e => e.requestId)
      .filter(id => !id.includes("/verify/")),
    [
      ...["R1/target", "R1/start", "R1/finish", "demo/accept-R1", "unit-error/start", "unit-error/finish"],
      ...["R2/target", "R2/start", "R2/finish"],
    ],
  );
  // A repeat finds its attempts and its decision, and writes nothing.
  assert.deepEqual(await call("project.demo"), summary);
  assert.equal(runs.length, 3);
});

test("project.demo: a run that fails does not leave the project busy", async t => {
  const { root, refused, call } = await projectHost(t, () => {});
  fs.writeFileSync(path.join(root, MARKER), TEST_MARKER);
  solver(t, () => Promise.reject(new Error("No solver")));
  assert.deepEqual(await refused("project.demo"), ["SERVICE_ERROR", "No solver"]);
  assert.equal((await refused("project.demo"))[0], "ATTEMPT_UNCERTAIN");
  assert.ok((await call("host.projects.close")).closed);
});

test("host.sample.open: the kind is checked before the progress ID, and no kind is the oscillator", async t => {
  const { hostDir, refused } = await projectHost(t);
  const badId = ["INVALID_REQUEST", "progressId must be 1-64 characters of [A-Za-z0-9_-]"];
  assert.deepEqual(await refused("host.sample.open", { kind: " none ", progressId: "" }), [
    "INVALID_REQUEST",
    "Unsupported sample project kind: none",
  ]);
  for (const kind of [undefined, null, "", "  ", " oscillator ", " gallery "])
    assert.deepEqual(await refused("host.sample.open", { kind, progressId: "" }), badId, String(kind));

  // Which sample is opened without a kind.
  solver(t, () => Promise.reject(new Error("No solver")));
  const marker = path.join(hostDir, "samples", "oscillator", MARKER);
  assert.deepEqual(await refused("host.sample.open", { kind: "" }), ["SERVICE_ERROR", "No solver"]);
  assert.equal(
    fs.readFileSync(marker, "utf8"),
    '{\n  "schema": 2,\n  "kind": "oscillator",\n  "managedByHost": true\n}',
    "the marker is there before the first run",
  );
  // The failed open is over: the next one starts again and finds the interrupted run, and the marker stays as it is.
  const custom = JSON.stringify({ schema: 2, kind: "oscillator", managedByHost: true, note: "kept" });
  fs.writeFileSync(marker, custom);
  assert.equal((await refused("host.sample.open"))[0], "ATTEMPT_UNCERTAIN");
  assert.equal(fs.readFileSync(marker, "utf8"), custom);
  fs.writeFileSync(marker, JSON.stringify({ schema: 2, kind: "gallery", managedByHost: true }));
  assert.deepEqual(await refused("host.sample.open"), ["INVALID_REQUEST", "Unmanaged sample"]);
});

test("host.sample.open: the folder and the answer of each kind", async t => {
  const { hostDir, send } = await projectHost(t);
  const runs = solver(t);
  /** A sample folder that an earlier host has left. */
  const seed = (dir: string, marker: object, more: (project: Project) => void = () => {}) => {
    const root = path.join(hostDir, "samples", dir);
    const project = new Project(root);
    more(project);
    const { projectId } = project;
    project.close();
    fs.writeFileSync(path.join(root, MARKER), JSON.stringify({ managedByHost: true, ...marker }));
    return { projectId, root };
  };
  for (const [kind, dir] of [
    ["gallery", "scientific-artifact-gallery"],
    ["manuscript", "linked-manuscript-lab"],
  ]) {
    const expected = seed(dir, { schema: 1, kind: dir });
    assert.deepEqual(await send("host.sample.open", { kind }), expected);
    assert.deepEqual(await send("host.sample.open", { kind: ` ${kind} ` }), expected);
    // FUN-05: its folder and marker are those of older versions, and the list says which sample it is.
    const { projects } = await send("host.projects.list", {});
    assert.equal(projects.find((p: { root: string }) => p.root === expected.root)?.sampleKind, kind);
  }
  // An oscillator of the first schema has no calibration and gets none.
  const oscillator = seed("oscillator", { schema: 1, kind: "oscillator" }, project => {
    const hash = project.json({ k: 4 });
    for (const attempt of ["R1", "R2", "unit-error"])
      project.commit({
        requestId: `${attempt}/start`,
        type: "RunRequested",
        data: { attempt, target: hash, source: hash, environment: hash },
      });
  });
  const opened = await send("host.sample.open", {});
  const summary = await send("project.inspect", { projectId: oscillator.projectId });
  assert.deepEqual(opened, {
    ...oscillator,
    sequence: summary.sequence,
    summary,
    sampleMarker: true,
    alreadyInitialized: false,
  });
  assert.deepEqual(runs, []);
});

test("host.inbox.*: the items of all projects, and an event with all of them after each change", async t => {
  const { hostDir, meta, call } = await projectHost(t, project => {
    seedTurn(project);
    seedPlans(project);
  });
  const raw = await rawClient(t, hostDir);
  const list = await raw.ok("host.inbox.list");
  assert.deepEqual(Object.keys(list), ["revision", "items"]);
  assert.ok(list.items.length > 0);
  const { streamId, ...first } = await raw.ok("host.inbox.subscribe");
  assert.deepEqual(first, list);

  const before = raw.frames.length;
  await call("harness.plan.reject", { planId: "p0" });
  await raw.upTo(before + 1);
  const now = await raw.ok("host.inbox.list");
  assert.equal(now.items.length, list.items.length - 1);
  assert.equal(now.revision, list.revision + 1);
  // One for the journal event, one from harness.plan.reject itself.
  const events = raw.frames.slice(before).filter(f => f.kind === "evt");
  assert.ok(events.length > 0);
  for (const event of events) assert.deepEqual(event, { kind: "evt", streamId, topic: "host.inbox", payload: now });

  assert.deepEqual(await raw.ok("journal.unsubscribe", { streamId }, meta), { unsubscribed: true });
  const ended = raw.frames.length;
  await call("harness.plan.reject", { planId: "p1" });
  await raw.ok("host.ping");
  assert.equal(raw.frames.length, ended + 1, "only the answer to the ping");
});

test("host.inbox.*: other items always have a higher revision, also after a change that the host was not told of", async t => {
  const { base, hostDir, send } = await projectHost(t, project => {
    seedTurn(project);
    seedPlans(project);
  });
  const raw = await rawClient(t, hostDir);
  await raw.ok("host.inbox.subscribe");
  const list = () => raw.ok("host.inbox.list");
  const start = await list();
  assert.deepEqual(await list(), start, "nothing changed, so the revision is the same");

  // A change without an event of the inbox: the next read finds it, whoever asks.
  const frames = raw.frames.length;
  const mock = t.mock.method(Project.prototype, "pendingInboxItems", () => []);
  const { client: ws } = await HostClient.connect({ hostDir, transport: "ws" });
  t.after(() => ws.close());
  const { streamId, ...first } = await ws.request("host.inbox.subscribe");
  assert.ok(streamId);
  assert.deepEqual(first, { revision: start.revision + 1, items: [] });
  assert.deepEqual(await list(), first, "all clients get the same revision");
  mock.mock.restore();
  assert.deepEqual(await list(), { revision: start.revision + 2, items: start.items }, "never a used one again");
  assert.equal(raw.frames.length, frames + 2, "only the two answers");

  // Projects that come and go change it too.
  const root = path.join(base, "second");
  const second = new Project(root);
  seedTurn(second);
  seedPlans(second);
  second.close();
  const { projectId } = await send("host.projects.open", { root });
  const both = await list();
  assert.equal(both.items.length, 2 * start.items.length);
  await send("host.projects.close", { projectId });
  assert.deepEqual(await list(), { revision: both.revision + 1, items: start.items });
  // The order in which this client got them, events and answers.
  const seen = raw.frames.flatMap(f => (f.kind === "evt" ? [(f.payload as RpcResult).revision] : []));
  assert.deepEqual(seen, [both.revision, both.revision + 1]);
});

test("host.inbox.list: an answer that comes after a newer event has a lower revision", async t => {
  const { hostDir, meta } = await projectHost(t, project => {
    seedTurn(project);
    seedPlans(project);
  });
  const raw = await rawClient(t, hostDir);
  await raw.ok("host.inbox.subscribe");
  const start = raw.frames.length;
  const [list] = await raw.inOnePiece(() =>
    Promise.all([raw.ok("host.inbox.list"), raw.ok("harness.plan.reject", { planId: "p0" }, meta)]),
  );
  const [first] = raw.frames.slice(start);
  assert.ok(first.kind === "evt", "the event comes first");
  const event = first.payload as RpcResult;
  assert.equal(event.items.length, list.items.length - 1);
  assert.ok(event.revision > list.revision);
});

test("*.unsubscribe: every name ends any subscription of this client, by streamId or subscriptionId", async t => {
  const { hostDir, meta, send } = await projectHost(t);
  const raw = await rawClient(t, hostDir);
  for (const method of ["journal.unsubscribe", "harness.events.unsubscribe", "harness.wire.unsubscribe"]) {
    const a = (await raw.ok("host.inbox.subscribe")).streamId;
    const b = (await raw.ok("journal.subscribe", {}, meta)).streamId;
    assert.deepEqual(await send(method, { streamId: a }, meta), { unsubscribed: false }, "of another client");
    assert.deepEqual(await raw.ok(method, { streamId: a, subscriptionId: b }), { unsubscribed: true });
    assert.deepEqual(await raw.ok(method, { streamId: a }), { unsubscribed: false }, "only once");
    // streamId came first above, so this one is still there. No project is needed.
    assert.deepEqual(await raw.ok(method, { streamId: "", subscriptionId: b }, { projectId: "closed" }), {
      unsubscribed: true,
    });
    assert.deepEqual(await raw.ok(method), { unsubscribed: false });
  }
});

test("journal.subscribe: the answer, then the rest of the journal once and in order, then new events", async t => {
  const total = 520;
  const { hostDir, projectId, meta, call, refused, journal } = await projectHost(t, project => {
    const digest = project.json({ k: 1 });
    for (let i = 0; i < total; i++)
      project.commit({
        requestId: `node-${i}`,
        type: "GraphNodeUpserted",
        data: { id: `claim:${i}`, kind: "claim", label: `Claim ${i}`, digest },
      });
  });
  for (const afterSequence of [-1, 0.5, total + 1])
    assert.deepEqual(await refused("journal.subscribe", { afterSequence }), [
      "INVALID_REQUEST",
      "Cursor outside the journal",
    ]);

  const raw = await rawClient(t, hostDir);
  const start = raw.frames.length;
  const { streamId, ...answer } = await raw.ok("journal.subscribe", {}, meta);
  const events = journal();
  assert.deepEqual(answer, {
    projectId,
    events: events.slice(0, 256),
    sequence: total,
    hasMore: true,
    nextAfter: 256,
  });
  // Two events: the target and the start of a run that fails.
  solver(t, () => Promise.reject(new Error("No solver")));
  await refused("science.oscillator.run", { attemptId: "A1" });
  await raw.upTo(start + 1 + (total - 256) + 2);
  assert.equal(raw.frames[start].kind, "res", "no event comes before the answer that names its stream");
  const frame = (payload: { seq: number }) => ({
    kind: "evt",
    streamId,
    topic: "journal.event",
    seq: payload.seq,
    payload,
  });
  assert.deepEqual(raw.frames.slice(start + 1), journal().slice(256).map(frame));

  // From a cursor, with a snapshot.
  const late = await raw.ok("journal.subscribe", { afterSequence: total, includeSnapshot: true }, meta);
  assert.deepEqual(late, {
    streamId: late.streamId,
    projectId,
    events: journal().slice(total),
    sequence: total + 2,
    hasMore: false,
    nextAfter: total + 2,
    snapshot: await call("project.inspect"),
  });
});

test("journal.subscribe: a refused subscription leaves nothing behind", async t => {
  const { server, projectId, call, refused } = await projectHost(t);
  const { projects, clients } = server as unknown as {
    projects: Map<string, Pick<ProjectRuntime, "journalSubs">>;
    clients: Set<Pick<HandlerClient, "cleanups">>;
  };
  const left = () => [projects.get(projectId)!.journalSubs.size, [...clients].map(c => c.cleanups.size)];
  assert.deepEqual(left(), [0, [0]]);
  for (const afterSequence of [-1, 0.5, 1e6])
    assert.equal((await refused("journal.subscribe", { afterSequence }))[0], "INVALID_REQUEST");
  assert.deepEqual(left(), [0, [0]], "a cursor outside the journal");
  const unhealthy = t.mock.method(Project.prototype, "assertHealthy", () => {
    throw new ServiceError("RECOVERY_REQUIRED", "Unhealthy");
  });
  assert.deepEqual(await refused("journal.subscribe"), ["RECOVERY_REQUIRED", "Unhealthy"]);
  unhealthy.mock.restore();
  assert.deepEqual(left(), [0, [0]], "a project that needs recovery");

  const { streamId } = await call("journal.subscribe");
  assert.deepEqual(left(), [1, [1]]);
  assert.deepEqual(await call("journal.unsubscribe", { streamId }), { unsubscribed: true });
  assert.deepEqual(left(), [0, [0]]);
});

test("journal.subscribe: an event committed right after the first page was read is sent, after the answer", async t => {
  const { hostDir, meta, journal } = await projectHost(t);
  const raw = await rawClient(t, hostDir);
  const start = raw.frames.length;
  const { subscribe } = Project.prototype;
  const mock = t.mock.method(Project.prototype, "subscribe", function (this: Project, ...args: [unknown, number]) {
    const page = subscribe.apply(this, args);
    mock.mock.restore();
    this.commit({
      requestId: "late",
      type: "GraphNodeUpserted",
      data: { id: "claim:late", kind: "claim", label: "Late", digest: this.json({ k: 1 }) },
    });
    return page;
  });
  const { streamId, events, hasMore } = await raw.ok("journal.subscribe", {}, meta);
  await raw.upTo(start + 2);
  const late = journal().at(-1)!;
  assert.equal(late.requestId, "late");
  assert.deepEqual([events, hasMore], [journal().slice(0, -1), false]);
  assert.equal(raw.frames[start].kind, "res");
  assert.deepEqual(raw.frames.slice(start + 1), [
    { kind: "evt", streamId, topic: "journal.event", seq: late.seq, payload: late },
  ]);
});

test("journal.subscribe: a request that commits, sent together with it, does not overtake the answer", async t => {
  for (const claims of [0, 300]) {
    const { hostDir, meta, journal } = await projectHost(t, project => {
      seedTurn(project);
      seedPlans(project);
      commitClaims(project, claims);
    });
    const raw = await rawClient(t, hostDir);
    const start = raw.frames.length;
    const before = journal();
    const [{ streamId, events }] = await raw.inOnePiece(() =>
      Promise.all([raw.ok("journal.subscribe", {}, meta), raw.ok("harness.plan.reject", { planId: "p0" }, meta)]),
    );
    const now = journal();
    assert.equal(now.length, before.length + 1);
    await raw.upTo(start + 2 + (now.length - events.length));
    const frames = raw.frames.slice(start);
    assert.ok(frames[0].kind === "res" && frames[0].ok, "the answer to journal.subscribe comes first");
    assert.equal((frames[0].result as RpcResult).streamId, streamId);
    const sent = frames.filter(f => f.kind === "evt").map(f => [f.streamId, f.seq]);
    assert.deepEqual(
      sent,
      now.slice(events.length).map(e => [streamId, e.seq]),
      `${before.length} events`,
    );
  }
});

test("journal.subscribe: events committed before the later pages are sent come after them, once each", async t => {
  const { hostDir, projectId, meta, journal } = await projectHost(t, project => commitClaims(project, 600));
  const raw = await rawClient(t, hostDir);
  // How many events the client has to catch up with: nothing, less than a page, one page, one event more, three pages.
  for (const behind of [0, 10, 256, 257, 600]) {
    const start = raw.frames.length;
    const total = journal().length;
    const afterSequence = total - behind;
    // Before the answer, after it but before the later pages, and after them.
    let last!: Promise<void>;
    onFirstPage(t, project => {
      queueMicrotask(() => commitClaims(project, 1));
      setImmediate(() => commitClaims(project, 2));
      last = new Promise(resolve => {
        setTimeout(() => {
          commitClaims(project, 1);
          resolve();
        }, 50);
      });
    });
    const { streamId, ...answer } = await raw.ok("journal.subscribe", { afterSequence }, meta);
    await last;
    const events = journal();
    assert.equal(events.length, total + 4);
    const page = events.slice(afterSequence, Math.min(afterSequence + 256, total));
    assert.deepEqual(
      answer,
      {
        projectId,
        events: page,
        sequence: total,
        hasMore: behind > 256,
        nextAfter: afterSequence + page.length,
      },
      `${behind} events behind`,
    );
    const rest = events.slice(afterSequence + page.length);
    await raw.upTo(start + 1 + rest.length);
    await raw.ok("journal.unsubscribe", { streamId }, meta);
    const frames = raw.frames.slice(start, -1);
    assert.deepEqual(
      frames.map(f => (f.kind === "res" ? "answer" : f.seq)),
      ["answer", ...rest.map(e => e.seq)],
      `${behind} events behind`,
    );
    assert.deepEqual(
      frames.slice(1),
      rest.map(payload => ({ kind: "evt", streamId, topic: "journal.event", seq: payload.seq, payload })),
    );
  }
});

test("journal.subscribe: a commit made while the later pages are being sent comes after them", async t => {
  const host = await projectHost(t, project => commitClaims(project, 300));
  const { hostDir, meta, journal } = host;
  const raw = await rawClient(t, hostDir);
  const start = raw.frames.length;
  onFirstPage(t, project => {
    const conn = [...hostState(host).clients].at(-1)!;
    const { send } = conn;
    conn.send = frame => {
      send(frame);
      // The first of the later events.
      if (frame.kind === "evt" && frame.seq === 257) commitClaims(project, 1);
    };
  });
  await raw.ok("journal.subscribe", {}, meta);
  await raw.upTo(start + 1 + 45);
  assert.equal(journal().length, 301);
  assert.deepEqual(
    raw.frames.slice(start + 1).map(f => f.kind === "evt" && f.seq),
    Array.from({ length: 45 }, (_, i) => 257 + i),
  );
});

test("journal.subscribe: a client that leaves before the later pages are sent gets none of them", async t => {
  const host = await projectHost(t, project => commitClaims(project, 300));
  const { hostDir, meta, journal } = host;
  const { journalSubs, clients } = hostState(host);

  // Unsubscribed after the answer.
  const raw = await rawClient(t, hostDir);
  const start = raw.frames.length;
  onFirstPage(t, project => {
    const conn = [...clients].at(-1)!;
    setImmediate(() => {
      commitClaims(project, 1);
      for (const end of conn.cleanups.values()) end();
      conn.cleanups.clear();
      commitClaims(project, 1);
    });
  });
  await raw.ok("journal.subscribe", {}, meta);
  await raw.ok("host.ping");
  assert.deepEqual(
    raw.frames.slice(start).map(f => f.kind),
    ["res", "res"],
    "only the two answers",
  );
  assert.equal(journalSubs.size, 0);
  assert.equal(journal().length, 302);

  // Disconnected: the subscription ends with the connection, and a later commit is not sent.
  const sent: string[] = [];
  const gone = new Promise<void>(resolve => {
    const { delete: remove } = journalSubs;
    journalSubs.delete = key => {
      resolve();
      return remove.call(journalSubs, key);
    };
  });
  onFirstPage(t, () => {
    const conn = [...clients].at(-1)!;
    conn.send = frame => void sent.push(frame.kind);
    conn.close();
  });
  void raw.ok("journal.subscribe", {}, meta);
  await gone;
  assert.equal(journalSubs.size, 0);
  const atEnd = sent.length;
  commitClaims(host.server.openProject(host.root).project, 1);
  await host.call("project.inspect");
  assert.equal(sent.length, atEnd, "nothing after the client left");
});

test("*.subscribe: the answer comes before the events of requests that were sent together with it", async t => {
  const { hostDir, meta } = await projectHost(t, project => {
    seedTurn(project);
    seedPlans(project);
  });
  const raw = await rawClient(t, hostDir);
  /** Sends the subscription and two requests in one piece. Returns the answer and the events, of which `count` come. */
  const together = async (method: string, others: [method: string, params: object][], count: number) => {
    const start = raw.frames.length;
    const [{ streamId, ...answer }] = await raw.inOnePiece(() =>
      Promise.all([raw.ok(method, {}, meta), ...others.map(([other, params]) => raw.ok(other, params, meta))]),
    );
    await raw.upTo(start + 1 + others.length + count);
    const frames = raw.frames.slice(start);
    assert.ok(frames[0].kind === "res" && frames[0].ok, `the answer to ${method} comes first`);
    assert.equal((frames[0].result as RpcResult).streamId, streamId);
    const events = frames.filter(f => f.kind === "evt");
    for (const event of events) assert.equal(event.streamId, streamId);
    assert.deepEqual(await raw.ok("journal.unsubscribe", { streamId }), { unsubscribed: true });
    return { answer, events, payloads: events.map(e => e.payload as RpcResult) };
  };

  const waiting = (await raw.ok("host.inbox.list")).items.length;
  const inbox = await together(
    "host.inbox.subscribe",
    ["p0", "p1"].map(planId => ["harness.plan.reject", { planId }]),
    4,
  );
  assert.equal(inbox.answer.items.length, waiting);
  // Two for each rejection: one for the journal event, one from harness.plan.reject itself.
  assert.deepEqual(
    inbox.payloads.map(p => p.items.length),
    [waiting - 1, waiting - 1, waiting - 2, waiting - 2],
  );

  const { revision } = (await raw.ok("host.config.get")).meta;
  const config = await together(
    "host.config.subscribe",
    ["ru", "en"].map(ui => ["host.config.update", { patch: { languages: { ui } } }]),
    2,
  );
  assert.equal(config.answer.config.meta.revision, revision);
  assert.deepEqual(
    config.events.map((e, i) => [e.seq, config.payloads[i].meta.revision, config.payloads[i].languages.ui]),
    [
      [1, revision + 1, "ru"],
      [2, revision + 2, "en"],
    ],
  );

  const harness = await together(
    "harness.events.subscribe",
    ["p2", "p3"].map(planId => ["harness.plan.revise", { planId, steps: STEPS }]),
    2,
  );
  assert.deepEqual(harness.answer, { runningTurns: [], queuedTurns: [], chatsNotSaved: null });
  assert.deepEqual(
    harness.payloads.map(p => p.type),
    ["plan.proposed", "plan.proposed"],
  );
});

test("*.subscribe: every event since the listener was added comes after the answer, once and in order", async t => {
  const host = await projectHost(t);
  const raw = await rawClient(t, host.hostDir);
  for (const [method, subs] of Object.entries(hostState(host).listeners)) {
    const start = raw.frames.length;
    let last!: Promise<void>;
    // In the handler, before the answer, after it, while the first ones are being sent, and later.
    onListener(subs, send => {
      const conn = [...hostState(host).clients].at(-1)!;
      const { send: write } = conn;
      conn.send = frame => {
        write(frame);
        if (frame.kind !== "evt") return;
        conn.send = write;
        send(4);
      };
      send(1);
      queueMicrotask(() => send(2));
      setImmediate(() => send(3));
      last = new Promise(resolve => {
        setTimeout(() => {
          send(5);
          resolve();
        }, 50);
      });
    });
    const { streamId } = await raw.ok(method, {}, host.meta);
    await last;
    await raw.upTo(start + 6);
    assert.deepEqual(await raw.ok("journal.unsubscribe", { streamId }), { unsubscribed: true });
    assert.equal(subs.size, 0);
    const frames = raw.frames.slice(start, -1);
    assert.deepEqual(
      frames.map(f => {
        if (f.kind === "res") return "answer";
        assert.equal(f.streamId, streamId);
        const payload = f.payload as RpcResult;
        return payload[0];
      }),
      ["answer", 1, 2, 3, 4, 5],
      method,
    );
  }
});

test("*.subscribe: a client that leaves before the first events are sent gets none of them", async t => {
  const host = await projectHost(t);
  const { listeners, clients } = hostState(host);
  for (const [method, subs] of Object.entries(listeners)) {
    // Unsubscribed after the answer.
    const raw = await rawClient(t, host.hostDir);
    const start = raw.frames.length;
    const conn = [...clients].at(-1)!;
    onListener(subs, send => {
      send(1);
      setImmediate(() => {
        for (const end of conn.cleanups.values()) end();
        conn.cleanups.clear();
        send(2);
      });
    });
    await raw.ok(method, {}, host.meta);
    await raw.ok("host.ping");
    assert.deepEqual(
      raw.frames.slice(start).map(f => f.kind),
      ["res", "res"],
      `${method}: only the two answers`,
    );
    assert.equal(subs.size, 0, method);

    // Disconnected before the answer. The host drops a WebSocket client at once.
    const { client: ws } = await HostClient.connect({ hostDir: host.hostDir, transport: "ws" });
    const leaving = [...clients].at(-1)!;
    const sent: string[] = [];
    onListener(subs, send => {
      leaving.send = frame => void sent.push(frame.kind);
      send(1);
      queueMicrotask(() => {
        leaving.close();
        send(2);
      });
    });
    await assert.rejects(ws.requestByName<unknown>(method, {}, host.meta), /closed/);
    await host.send("host.ping", {});
    assert.equal(subs.size, 0, method);
    assert.ok(!sent.includes("evt"), `${method}: no event after the client left`);
  }
});

test("*.subscribe: a refused subscription leaves nothing behind", async t => {
  const host = await projectHost(t);
  const { listeners, clients } = hostState(host);
  t.mock.method(Project.prototype, "pendingInboxItems", () => {
    throw new ServiceError("RECOVERY_REQUIRED", "Unhealthy");
  });
  const outcomes = [];
  for (const method of ["host.inbox.subscribe", "harness.events.subscribe", "harness.wire.subscribe"]) {
    outcomes.push((await host.refused(method, {}, { projectId: "closed" }))[0]);
    assert.equal(listeners[method].size, 0, method);
  }
  assert.deepEqual(outcomes, ["RECOVERY_REQUIRED", "PROJECT_NOT_OPEN", "PROJECT_NOT_OPEN"]);
  for (const conn of clients) assert.equal(conn.cleanups.size, 0);
});

test("journal.receipt and journal.verify: the request ID comes from the params, never from meta", async t => {
  const { projectId, meta, call, refused, journal } = await projectHost(t, project => {
    seedResults(project);
    project.commit({
      requestId: "decision",
      type: "Rejected",
      data: { attempt: "R1", expectedTarget: project.target, expectedAccepted: null, reason: "Wrong" },
    });
  });
  const receipt = await call("journal.receipt", { requestId: "decision" });
  const event = journal().at(-1)!;
  assert.deepEqual(
    [receipt.projectId, receipt.requestId, receipt.seq, receipt.decision, receipt.candidate],
    [projectId, "decision", event.seq, "Rejected", "R1"],
  );
  assert.equal(await call("journal.receipt", { requestId: "none" }), null);
  const missing = ["INVALID_REQUEST", "Missing request ID"];
  assert.deepEqual(await refused("journal.receipt", {}, { ...meta, requestId: "decision" }), missing);
  assert.deepEqual(await refused("journal.receipt", { requestId: 5 }), missing);

  const verified = await call("journal.verify");
  assert.deepEqual([verified.ok, verified.projectId, verified.sequence], [true, projectId, journal().length]);
  assert.ok(verified.objectsVerified > 0);
});
