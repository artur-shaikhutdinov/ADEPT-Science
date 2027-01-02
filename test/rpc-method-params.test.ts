// @story US-113, US-120
// The params of the methods in the RPC method map (R2, #62). The first tests pin the outcome of what the web client, the
// CLI and older clients send, and of odd input: a row is one request and its outcome, "ok" or the failure code. The table
// at the end shows for every method in the map that invalid params are refused before any side effect.
import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ApprovalHistoryItem, RpcMethod, ServiceError } from "../packages/contracts/src/index.ts";
import { InMemoryKeychainBackend } from "../packages/harness/src/index.ts";
import type { Project } from "../packages/storage/src/index.ts";
import { rpcHost, seedPlans, seedResults, seedTurn, STEPS, type Meta, type TestContext } from "./rpc-fixture.ts";

const APPROVALS = 40;

/** Commits approvals `a0`, `a1`, …: the host revoked `a3`, the others have no decision. */
function seedApprovals(project: Project) {
  seedTurn(project);
  for (let i = 0; i < APPROVALS; i++) {
    project.commit({
      requestId: `approval/a${i}/request`,
      type: "ApprovalRequested",
      data: {
        sessionId: "s1",
        turnId: "t1",
        approvalId: `a${i}`,
        toolName: "Write",
        summary: "",
        permissionMode: "supervised",
        threadId: "thread-a",
      },
    });
  }
  project.commit({
    requestId: "approval/a3/revoke",
    type: "ApprovalResolved",
    data: { sessionId: "s1", turnId: "t1", approvalId: "a3", decision: "revoked", reason: "Client disconnected" },
  });
}

async function fixture(t: TestContext) {
  const host = await rpcHost(t, seedApprovals);
  const approval = async (id: string): Promise<ApprovalHistoryItem> => {
    const { approvals } = await host.send("harness.approval.list", {}, { projectId: host.projectId });
    return approvals.find((a: ApprovalHistoryItem) => a.approvalId === id);
  };
  return { ...host, approval };
}

test("host.projects.list needs no params and ignores what it does not know", async t => {
  const { check, projectId, send } = await fixture(t);
  await check("host.projects.list", [
    ["no params (web, CLI)", undefined, undefined, "ok"],
    ["null params", null, undefined, "ok"],
    ["empty params", {}, undefined, "ok"],
    ["unknown fields", { projectId: 5, requestId: {}, later: true }, undefined, "ok"],
    ["unrelated meta", {}, { projectId: "nope", requestId: "r" }, "ok"],
    ["params that are not an object", "x", undefined, "INVALID_REQUEST"],
    ["params that are an array", [], undefined, "INVALID_REQUEST"],
  ]);
  const { projects, recent, restore } = await send("host.projects.list", undefined);
  assert.deepEqual(
    projects.map((p: { projectId: string }) => p.projectId),
    [projectId],
  );
  assert.equal(recent.length, 1);
  assert.deepEqual(restore, { at: null, skipped: [] });
});

test("host.projects.open: root, mustExist and expectedProjectId", async t => {
  const { base, root, projectId, check, send } = await fixture(t);
  const file = path.join(base, "file");
  fs.writeFileSync(file, "");
  const at = (name: string) => path.join(base, name);
  await check("host.projects.open", [
    ["root (web, CLI)", { root }, undefined, "ok"],
    ["a recent (web)", { root, mustExist: true, expectedProjectId: projectId }, undefined, "ok"],
    ["unknown fields and unrelated meta", { root, later: 1, projectId: 5 }, { projectId: 5, requestId: {} }, "ok"],
    ["no params", undefined, undefined, "INVALID_REQUEST"],
    ["params that are not an object", "x", undefined, "INVALID_REQUEST"],
    ["no root", {}, undefined, "INVALID_REQUEST"],
    ["empty root", { root: "" }, undefined, "INVALID_REQUEST"],
    ["blank root", { root: "  " }, undefined, "INVALID_REQUEST"],
    ["root of another type", { root: 5 }, undefined, "INVALID_REQUEST"],
    ["null expectedProjectId", { root: at("n1"), expectedProjectId: null }, undefined, "INVALID_REQUEST"],
    ["expectedProjectId of another type", { root: at("n2"), expectedProjectId: 5 }, undefined, "INVALID_REQUEST"],
    ["empty expectedProjectId", { root: at("n3"), expectedProjectId: "" }, undefined, "PROJECT_NOT_FOUND"],
    ["expectedProjectId, no project", { root: at("n4"), expectedProjectId: "x" }, undefined, "PROJECT_NOT_FOUND"],
    ["another project is open there", { root, expectedProjectId: "x" }, undefined, "PROJECT_MISMATCH"],
    ["mustExist, no project", { root: at("n5"), mustExist: true }, undefined, "PROJECT_NOT_FOUND"],
    ["root with a NUL byte", { root: at("a\0b") }, undefined, "SERVICE_ERROR"],
    ["root is a file", { root: file }, undefined, "SERVICE_ERROR"],
    ["null mustExist", { root: at("made-null"), mustExist: null }, undefined, "ok"],
    ["mustExist of another type", { root: at("n6"), mustExist: "true" }, undefined, "INVALID_REQUEST"],
  ]);
  assert.deepEqual(fs.readdirSync(base).sort(), ["file", "host", "made-null", "proj"]);
  await assert.rejects(send("host.projects.open", {}), /^ServiceError: root path is required$|^Error: root path is/);
  await assert.rejects(
    send("host.projects.open", { root, expectedProjectId: 5 }),
    /expectedProjectId must be a string/,
  );
});

test("host.projects.open: a root that depends on the working directory of the host is refused", async t => {
  const { base, root, projectId, send } = await fixture(t);
  const here = path.relative(process.cwd(), root);
  // On another drive there is no relative path to the project.
  const byCwd = path.isAbsolute(here) ? [] : [here];
  const byDrive = process.platform === "win32" ? [root.slice(2), root.slice(2).replaceAll("\\", "/"), "C:proj"] : [];
  // With mustExist, a host that accepts one of them creates nothing.
  for (const relative of ["proj", "./proj", "..", projectId, ...byCwd, ...byDrive]) {
    await assert.rejects(send("host.projects.open", { root: relative, mustExist: true }), (err: ServiceError) => {
      assert.equal(err.failure.code, "INVALID_REQUEST", relative);
      assert.match(err.failure.message, /^root path must be an absolute path/, relative);
      return true;
    });
  }

  // The CLI resolves its argument from its own working directory. Where a method takes the project, its ID still works.
  const cli = async (...args: string[]) => {
    const file = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const env = { ...process.env, ADEPT_HOST_DIR: path.join(base, "host") };
    return JSON.parse(
      (await promisify(childProcess.execFile)(process.execPath, [file, ...args], { cwd: base, env })).stdout,
    );
  };
  assert.equal((await cli("host-open", "proj")).projectId, projectId);
  assert.equal((await cli("host-close", projectId)).closed, projectId);
  assert.equal((await cli("host-open", "./proj")).projectId, projectId);
  assert.equal((await cli("host-close", root)).closed, projectId);
});

test("host.projects.close: the project comes from meta or from params, by ID or by root", async t => {
  const { root, projectId, check, send } = await fixture(t);
  await check("host.projects.close", [
    ["no project", {}, undefined, "INVALID_REQUEST"],
    ["no params", undefined, undefined, "INVALID_REQUEST"],
    ["project of another type", { projectId: 5 }, undefined, "INVALID_REQUEST"],
    ["blank project", { projectId: " " }, undefined, "INVALID_REQUEST"],
    ["empty meta wins over params", { projectId }, { projectId: "" }, "INVALID_REQUEST"],
    ["wrong meta wins over params", { projectId }, { projectId: 5 }, "INVALID_REQUEST"],
    ["unknown project", { projectId: "nope" }, undefined, "PROJECT_NOT_OPEN"],
    ["in params (web, CLI)", { projectId }, undefined, "ok"],
    ["already closed", { projectId }, undefined, "PROJECT_NOT_OPEN"],
  ]);
  await assert.rejects(send("host.projects.close", {}), /projectId is required/);
  const reopen = () => send("host.projects.open", { root });
  await reopen();
  await check("host.projects.close", [["by root (CLI host-close PROJECT)", { projectId: root }, undefined, "ok"]]);
  await reopen();
  await check("host.projects.close", [["in meta", {}, { projectId }, "ok"]]);
  await reopen();
  await check("host.projects.close", [["null meta falls back to params", { projectId }, { projectId: null }, "ok"]]);
  await reopen();
  await check("host.projects.close", [["meta wins over odd params", { projectId: 5, later: 1 }, { projectId }, "ok"]]);
});

test("harness.approval.list: the project and the optional filters", async t => {
  const { root, projectId, check, send } = await fixture(t);
  const meta = { projectId };
  await check("harness.approval.list", [
    ["thread filter (web)", { threadId: "thread-a" }, meta, "ok"],
    ["no filter", {}, meta, "ok"],
    ["no params", undefined, meta, "ok"],
    ["project in params", { projectId }, undefined, "ok"],
    ["project by root", { projectId: root }, undefined, "ok"],
    ["odd params, project in meta", { projectId: 5, later: 1 }, meta, "ok"],
    ["no project", { threadId: "thread-a" }, undefined, "INVALID_REQUEST"],
    ["project of another type", { projectId: [] }, undefined, "INVALID_REQUEST"],
    ["unknown project", { projectId: "nope" }, undefined, "PROJECT_NOT_OPEN"],
    ["unknown project and a wrong filter", { projectId: "nope", threadId: 5 }, undefined, "PROJECT_NOT_OPEN"],
    ["threadId of another type", { threadId: 5 }, meta, "INVALID_REQUEST"],
    ["sessionId of another type", { sessionId: ["s1"] }, meta, "INVALID_REQUEST"],
    ["params that are not an object", "x", meta, "INVALID_REQUEST"],
  ]);
  const count = async (params: unknown) => (await send("harness.approval.list", params, meta)).approvals.length;
  assert.equal(await count({ threadId: "thread-a" }), APPROVALS);
  assert.equal(await count({ threadId: "thread-b" }), 0);
  assert.equal(await count({ sessionId: "s1", threadId: "thread-a" }), APPROVALS);
  assert.equal(await count({ sessionId: "other" }), 0);
  // An empty or null filter means no filter.
  for (const empty of ["", null]) assert.equal(await count({ threadId: empty, sessionId: empty }), APPROVALS);
});

test("harness.approval.decide: project, approval, decision, reason and request ID", async t => {
  const { projectId, check, approval, journal, send } = await fixture(t);
  const meta = { projectId };
  await check("harness.approval.decide", [
    ["as the web sends it", { approvalId: "a0", decision: "deny" }, meta, "ok"],
    ["all in params", { projectId, approvalId: "a1", decision: "allow-once", reason: "fine" }, undefined, "ok"],
    ["allow-session", { approvalId: "a2", decision: "allow-session" }, meta, "ok"],
    ["unknown fields", { approvalId: "a4", decision: "deny", later: 1, projectId: 5 }, meta, "ok"],
    ["null reason and request ID", { approvalId: "a5", decision: "deny", reason: null, requestId: null }, meta, "ok"],
    ["empty reason and request ID", { approvalId: "a6", decision: "deny", reason: "", requestId: "" }, meta, "ok"],
    ["request ID in params", { approvalId: "a7", decision: "deny", requestId: "in-params" }, meta, "ok"],
    [
      "request ID in meta",
      { approvalId: "a8", decision: "deny", requestId: 9 },
      { projectId, requestId: "in-meta" },
      "ok",
    ],
    ["no project", { approvalId: "a9", decision: "deny" }, undefined, "INVALID_REQUEST"],
    ["unknown project", { projectId: "nope", approvalId: "a9", decision: "deny" }, undefined, "PROJECT_NOT_OPEN"],
    ["unknown project, wrong decision", { projectId: "nope", decision: 5 }, undefined, "PROJECT_NOT_OPEN"],
    ["no params", undefined, meta, "INVALID_REQUEST"],
    ["params that are not an object", "x", meta, "INVALID_REQUEST"],
    ["no approval", { decision: "deny" }, meta, "INVALID_REQUEST"],
    ["unknown approval", { approvalId: "zz", decision: "deny" }, meta, "INVALID_REQUEST"],
    ["approval of another type", { approvalId: 5, decision: "deny" }, meta, "INVALID_REQUEST"],
    ["approval in an array", { approvalId: ["a10"], decision: "deny" }, meta, "INVALID_REQUEST"],
    ["no decision", { approvalId: "a9" }, meta, "INVALID_REQUEST"],
    ["revoked, which only the host may do", { approvalId: "a14", decision: "revoked" }, meta, "INVALID_REQUEST"],
    ["unknown decision", { approvalId: "a9", decision: "allow" }, meta, "INVALID_REQUEST"],
    ["decision of another type", { approvalId: "a9", decision: ["deny"] }, meta, "INVALID_REQUEST"],
    ["decided before", { approvalId: "a0", decision: "deny" }, meta, "REVIEW_CONFLICT"],
    ["revoked before", { approvalId: "a3", decision: "deny" }, meta, "APPROVAL_REVOKED"],
    ["decided before, wrong decision", { approvalId: "a0", decision: "bad" }, meta, "INVALID_REQUEST"],
    ["revoked before, wrong decision", { approvalId: "a3", decision: "bad" }, meta, "INVALID_REQUEST"],
    ["request ID used before", { approvalId: "a9", decision: "deny", requestId: "turn" }, meta, "REQUEST_ID_REUSED"],
    ["reason of another type", { approvalId: "a11", decision: "deny", reason: { x: 1 } }, meta, "INVALID_REQUEST"],
    ["request ID is a number", { approvalId: "a12", decision: "deny", requestId: 5 }, meta, "INVALID_REQUEST"],
  ]);
  assert.equal((await approval("a9")).decision, undefined, "a refused decision leaves the approval pending");
  assert.equal((await approval("a1")).reason, "fine");
  assert.equal((await approval("a3")).decision, "revoked", "a revocation in the journal is still read");
  const resolved = new Map(
    journal()
      .filter(e => e.type === "ApprovalResolved")
      .map(e => [(e.data as { approvalId: string }).approvalId, e]),
  );
  assert.equal(resolved.get("a0")?.requestId, "approval/a0/resolve");
  assert.equal(resolved.get("a5")?.requestId, "approval/a5/resolve");
  assert.equal(resolved.get("a6")?.requestId, "approval/a6/resolve");
  assert.equal(resolved.get("a7")?.requestId, "in-params");
  assert.equal(resolved.get("a8")?.requestId, "in-meta");
  for (const id of ["a9", "a10", "a11", "a12", "a14"]) assert.equal(resolved.has(id), false, `${id} was not decided`);

  const result = await send("harness.approval.decide", { approvalId: "a13", decision: "deny" }, meta);
  assert.deepEqual(result, {
    approvalId: "a13",
    sessionId: "s1",
    turnId: "t1",
    decision: "deny",
    seq: journal().length,
  });
});

test("an object as request ID is refused and does not break the project", async t => {
  const { root, projectId, check, outcome } = await fixture(t);
  const meta = { projectId };
  // Before the check the event reached the journal, the SQLite index refused the ID (RECOVERY_REQUIRED), and the
  // journal could not be replayed any more: the project did not open again.
  await check("harness.approval.decide", [
    ["request ID is an object", { approvalId: "a0", decision: "deny", requestId: { q: 1 } }, meta, "INVALID_REQUEST"],
    ["in meta", { approvalId: "a0", decision: "deny" }, { projectId, requestId: { q: 1 } }, "INVALID_REQUEST"],
    ["the next request", { approvalId: "a0", decision: "deny" }, meta, "ok"],
  ]);
  assert.equal(await outcome("host.projects.close", {}, meta), "ok");
  assert.equal(await outcome("host.projects.open", { root }), "ok");
});

/** Values of a whole number that are outside its limits, a fraction, or a text. */
const outside = (name: string, min: number, max: number): [string, unknown][] =>
  [min - 1, max + 1, min + 0.5, String(min)].map(v => [name, v]);

type InvalidRow = [label: string, params: unknown, message: RegExp, meta?: Meta];
type InvalidContext = { root: string; fresh: string; projectId: string; target: string };

const NO_OBJECT: InvalidRow[] = [
  ["params are a string", "x", /params must be an object/],
  ["params are an array", [], /params must be an object/],
];

const artifactRows = ({ projectId, target }: InvalidContext): InvalidRow[] => {
  const valid = { projectId, attemptId: "R0", artifactId: "T", digest: target };
  return [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { ...valid, projectId: undefined }, /projectId is required/],
    ["no attempt", { ...valid, attemptId: undefined }, /attemptId must be a string/],
    ["no artifact", { ...valid, artifactId: undefined }, /artifactId must be a string/],
    ["null digest", { ...valid, digest: null }, /digest must be a string/],
  ];
};

const onlyProjectRows = ({ projectId }: InvalidContext): InvalidRow[] => [
  ["params are a string", "x", /params must be an object/, { projectId }],
  ["no project", {}, /projectId is required/],
  ["project", { projectId: [projectId] }, /projectId is required/],
];

const unsubscribeRows = (): InvalidRow[] => [
  ...NO_OBJECT,
  ["streamId", { streamId: 5 }, /streamId must be a string/],
  ["subscriptionId", { subscriptionId: ["x"] }, /subscriptionId must be a string/],
];

const turnRows = ({ projectId }: InvalidContext): InvalidRow[] => {
  const valid = { projectId, sessionId: "s1", prompt: "Change k" };
  return [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { ...valid, projectId: undefined }, /projectId is required/],
    ["no session", { ...valid, sessionId: null }, /sessionId is required/],
    ["session", { ...valid, sessionId: ["s1"] }, /sessionId is required/],
    ["no prompt", { ...valid, prompt: undefined }, /prompt is required/],
    ["prompt", { ...valid, prompt: ["Change k"] }, /prompt is required/],
    ["requestId", { ...valid, requestId: 5 }, /requestId must be a string/],
    ["turnId", { ...valid, turnId: 5 }, /turnId must be a string/],
    ["threadId", { ...valid, threadId: 5 }, /threadId must be a string/],
    ["taskId", { ...valid, taskId: 5 }, /taskId must be a string/],
    ["mode", { ...valid, mode: "Plan" }, /mode must be plan, research or review/],
    ["empty mode", { ...valid, mode: "" }, /mode must be plan, research or review/],
    ["mutating", { ...valid, mutating: "true" }, /mutating must be a boolean/],
    ["approvedPlanId", { ...valid, approvedPlanId: ["p0"] }, /approvedPlanId must be a string/],
    ["approvedPlanRevision", { ...valid, approvedPlanRevision: "1" }, /approvedPlanRevision must be a number/],
    ["approvedPlanDigest", { ...valid, approvedPlanDigest: 5 }, /approvedPlanDigest must be a string/],
    ["pinnedModel", { ...valid, pinnedModel: 5 }, /pinnedModel must be a string/],
    ["awaitCompletion", { ...valid, awaitCompletion: "no" }, /awaitCompletion must be a boolean/],
    ["permissionMode", { ...valid, permissionMode: "supervised" }, /permissionMode is not for a turn/],
    ["a misspelled plan", { ...valid, aprovedPlanId: "p0" }, /^Unknown field: aprovedPlanId$/],
    ["a misspelled mode and no prompt", { ...valid, prompt: undefined, Mode: "plan" }, /^Unknown field: Mode$/],
  ];
};

/** Their other params are never refused: the stop must work. */
const cancelRows = ({ projectId }: InvalidContext): InvalidRow[] => [
  ["params are a string", "x", /params must be an object/, { projectId }],
  ["no project", { sessionId: "s1" }, /projectId is required/],
];

const sessionRows = ({ projectId }: InvalidContext): InvalidRow[] => [
  ["params are a string", "x", /params must be an object/, { projectId }],
  ["no project", { sessionId: "s1" }, /projectId is required/],
  ["no session", { projectId }, /sessionId is required/],
  ["session", { projectId, sessionId: ["s1"] }, /sessionId is required/],
];

const threadRows = ({ projectId }: InvalidContext): InvalidRow[] => [
  ["params are a string", "x", /params must be an object/, { projectId }],
  ["no project", { threadId: "thread-a" }, /projectId is required/],
  ["no chat", { projectId }, /threadId is required/],
  ["chat", { projectId, threadId: ["thread-a"] }, /threadId is required/],
];

const evidenceRows = ({ projectId }: InvalidContext): InvalidRow[] => [
  ["params are a string", "x", /params must be an object/, { projectId }],
  ["no project", { attemptId: "R0" }, /projectId is required/],
  ["no attempt", { projectId }, /attemptId is required/],
  ["attempt", { projectId, attemptId: ["R0"] }, /attemptId is required/],
  ["resultId", { projectId, attemptId: "", resultId: ["R0"] }, /attemptId is required/],
];

const SOURCE = { datasetId: "d", revision: 1, digest: "0".repeat(64) };
const ofTable = ({ projectId }: InvalidContext): InvalidRow[] => [
  ["no project", { source: SOURCE }, /projectId is required/],
  ["no source", { projectId }, /source must be an object/],
  ["source", { projectId, source: "d" }, /source must be an object/],
  ["a list", { projectId, source: [SOURCE] }, /source must be an object/],
  ["digest", { projectId, source: { ...SOURCE, digest: 5 } }, /digest must be a string/],
  ["revision", { projectId, source: { ...SOURCE, revision: "1" } }, /revision must be a number/],
  ["datasetId", { projectId, source: { ...SOURCE, datasetId: ["d"] } }, /datasetId must be a string/],
  ["attemptId", { projectId, source: { attemptId: ["R0"] } }, /attemptId must be a string/],
  ["artifactId", { projectId, source: { attemptId: "R0", artifactId: 5 } }, /artifactId must be a string/],
  ["a result and a dataset", { projectId, source: { ...SOURCE, attemptId: "R0" } }, /a result or a dataset, not both/],
];
/** What every method refuses that takes the view of the window. */
const invalidView = (valid: { projectId: string; [name: string]: unknown }): InvalidRow[] => {
  const filter = (more: unknown) => ({ ...valid, filters: [{ id: "x", op: "=", value: 1, ...(more as object) }] });
  return [
    ...ofTable({ projectId: valid.projectId } as InvalidContext).map(([label, params, message]): InvalidRow => [
      label,
      { ...valid, projectId: undefined, source: undefined, ...(params as object) },
      message,
    ]),
    ["search", { ...valid, search: 5 }, /search must be a string/],
    ["filters", { ...valid, filters: {} }, /filters must be a list/],
    ["null filters", { ...valid, filters: null }, /filters must be a list/],
    ["a filter", { ...valid, filters: ["x"] }, /Each filter must be an object/],
    ["id of a filter", filter({ id: 5 }), /id of a filter must be a string/],
    ["op of a filter", filter({ op: "~" }), /op of a filter must be one of: = != > >= < <= null present/],
    ["value of a filter", filter({ value: [1] }), /value of a filter must be a string, a number or a boolean/],
    ["no value of a filter", filter({ value: undefined }), /value of a filter is required/],
    ["null value of a filter", filter({ value: null }), /value of a filter is required/],
    ["an unknown field of a filter", filter({ or: true }), /^Unknown field: filters\.0\.or$/],
    ["any", { ...valid, any: "false" }, /any must be a boolean/],
    ["sort", { ...valid, sort: "x" }, /sort must be a list/],
    ["an entry of sort", { ...valid, sort: ["x"] }, /Each entry of sort must be an object/],
    ["id of an entry of sort", { ...valid, sort: [{}] }, /id of an entry of sort must be a string/],
    ["desc", { ...valid, sort: [{ id: "x", desc: "true" }] }, /desc must be a boolean/],
    ["an unknown field of sort", { ...valid, sort: [{ id: "x", dir: 1 }] }, /^Unknown field: sort\.0\.dir$/],
    ["offset", { ...valid, offset: "all" }, /offset must be a number/],
    ["null offset", { ...valid, offset: null }, /offset must be a number/],
    ...["sigma", "low", "high"].map((name): InvalidRow => [
      name,
      { ...valid, [name]: 5 },
      new RegExp(`^${name} must be a string$`),
    ]),
    ["original", { ...valid, original: 1 }, /original must be a boolean/],
    ["safe", { ...valid, safe: "false" }, /safe must be a boolean/],
    ["null safe", { ...valid, safe: null }, /safe must be a boolean/],
    ["bom", { ...valid, bom: "true" }, /bom must be a boolean/],
    ["an unknown field", { ...valid, filter: [] }, /^Unknown field: filter$/],
  ];
};
const invalidPlot = (valid: { projectId: string; [name: string]: unknown }): InvalidRow[] => [
  ...invalidView(valid),
  ["no x", { ...valid, x: undefined }, /x is required/],
  ["y", { ...valid, y: ["y"] }, /y is required/],
  ["ys", { ...valid, ys: "y" }, /ys must be a list of strings/],
  ["an entry of ys", { ...valid, ys: [1] }, /An entry of ys must be a string/],
  ["xRange", { ...valid, xRange: 5 }, /xRange must be two numbers/],
  ["one end of xRange", { ...valid, xRange: [1] }, /xRange must be two numbers/],
  ["null as an end of xRange", { ...valid, xRange: [1, null] }, /An end of xRange must be a number/],
];
const invalidFit = (valid: { projectId: string; [name: string]: unknown }): InvalidRow[] => [
  ...invalidView(valid),
  ["no x", { ...valid, x: undefined }, /x is required/],
  ["empty y", { ...valid, y: "" }, /y is required/],
  ["no model", { ...valid, model: undefined }, /model must be one of: linear, quadratic, power, exponential/],
  ["model", { ...valid, model: "cubic" }, /model must be one of/],
  ["a misspelled weight", { ...valid, sigmaY: "s" }, /^Unknown field: sigmaY$/],
];
const invalidOptions = (valid: object): InvalidRow[] => {
  const options = (more: object) => ({ ...valid, options: { format: "csv", ...more } });
  return [
    ["no options", { ...valid, options: undefined }, /options must be an object/],
    ["options", { ...valid, options: "csv" }, /options must be an object/],
    ["no format", options({ format: undefined }), /format must be a string/],
    ["separator", options({ separator: 5 }), /separator must be a string/],
    ["encoding", options({ encoding: "latin1" }), /encoding must be utf8 or cp1251/],
    ["header", options({ header: "false" }), /header must be a boolean/],
    ["null header", options({ header: null }), /header must be a boolean/],
    ["decimal", options({ decimal: "comma" }), /decimal must be a point or a comma/],
    ["missing", options({ missing: "NA" }), /missing must be a list of strings/],
    ["an entry of missing", options({ missing: [0] }), /An entry of missing must be a string/],
    ["an unknown option", options({ decimals: "," }), /^Unknown field: options\.decimals$/],
  ];
};
const side = (projectId: string, revision: number) => ({
  ...SOURCE,
  projectId,
  revision,
  kind: "table",
  schemaDigest: "0".repeat(64),
});
const invalidComparison = ({ projectId }: InvalidContext): InvalidRow[] => {
  const refs = [side(projectId, 1), side(projectId, 2)];
  const valid = { projectId, refs };
  const first = (more: object) => ({ ...valid, refs: [{ ...refs[0], ...more }, refs[1]] });
  const query = (more: object) => ({ ...valid, query: { keys: [["x", "x"]], ...more } });
  return [
    ["no project", { refs }, /projectId is required/],
    ["no refs", { projectId }, /Select two resources/],
    ["one ref", { projectId, refs: [refs[0]] }, /Select two resources/],
    ["three refs", { projectId, refs: [...refs, refs[0]] }, /Select two resources/],
    ["refs that are no list", { projectId, refs: { length: 2 } }, /Select two resources/],
    ["a ref", { projectId, refs: [refs[0], "d"] }, /Each of refs must be an object/],
    ["a null ref", { projectId, refs: [null, refs[1]] }, /Each of refs must be an object/],
    ["a ref without a project", first({ projectId: undefined }), /projectId of a ref is required/],
    ["attemptId of a ref", first({ attemptId: 5 }), /attemptId must be a string/],
    ["inputRevision of a ref", first({ inputRevision: 5 }), /inputRevision must be a string/],
    ["schemaDigest of a ref", first({ schemaDigest: 5 }), /schemaDigest must be a string/],
    ["revision of a ref", first({ revision: "1" }), /revision must be a number/],
    ["a result and a dataset", first({ attemptId: "R0" }), /a result or a dataset, not both/],
    ["confirmed", { ...valid, confirmed: "false" }, /confirmed must be a boolean/],
    ["operationKey", { ...valid, operationKey: 5 }, /operationKey must be a string/],
    ["query", { ...valid, query: "x" }, /query must be an object/],
    ["empty query", { ...valid, query: "" }, /query must be an object/],
    ["keys", query({ keys: "x" }), /keys must be a list/],
    ["an entry of keys", query({ keys: ["xx"] }), /An entry of keys must be the names of two columns/],
    ["a name in keys", query({ keys: [["x", 1]] }), /An entry of keys must be a string/],
    ["time", query({ time: "t" }), /time must be the names of two columns/],
    ["columns", query({ columns: {} }), /columns must be a list/],
    ["an entry of columns", query({ columns: [["x"]] }), /An entry of columns must be the names of two columns/],
    ["manual", query({ manual: [1] }), /manual must be an object/],
    ["an entry of manual", query({ manual: { "1": "2" } }), /An entry of manual must be a number/],
    ...["atol", "rtol", "seconds", "offsetSeconds"].flatMap((name): InvalidRow[] => [
      [name, query({ [name]: "far" }), new RegExp(`^${name} must be a number$`)],
      ["null " + name, query({ [name]: null }), new RegExp(`^${name} must be a number$`)],
    ]),
    ["reuse", query({ reuse: "false" }), /reuse must be a boolean/],
    ["zones", query({ zones: 60 }), /zones must be an object/],
    ["a of zones", query({ zones: { a: "east" } }), /a of zones must be a number/],
    ["an unknown zone", query({ zones: { c: 0 } }), /^Unknown field: query\.zones\.c$/],
    ["seriesId", query({ seriesId: 5 }), /seriesId must be a string/],
    ["x", query({ x: 5 }), /x must be a string/],
    ["y", query({ y: ["y"] }), /y must be a string/],
    ["confirmAxes", query({ confirmAxes: "true" }), /confirmAxes must be a boolean/],
    ["an unknown field of query", query({ atoll: 2 }), /^Unknown field: query\.atoll$/],
  ];
};
const ofSnapshot = ({ projectId }: InvalidContext): InvalidRow[] => [
  ["no project", { snapshotId: "0".repeat(64) }, /projectId is required/],
  ["no snapshot", { projectId }, /expected string/],
  ["snapshot", { projectId, snapshotId: "x" }, /Expected 64-char hex SHA-256 digest/],
];
const invalidCancel = ({ projectId }: InvalidContext): InvalidRow[] => [
  ["params are a string", "x", /params must be an object/, { projectId }],
  ["id", { projectId, id: 0 }, /id must be a string/],
  ["token", { projectId, token: ["x"] }, /token must be a string/],
  ["a misspelled token", { projectId, tokn: "x" }, /^Unknown field: tokn$/],
  ["no name", { projectId }, /^Name the operation to cancel by its id or its token$/],
  ["empty names", { projectId, id: "", token: null }, /^Name the operation to cancel by its id or its token$/],
];

/** One row for each wrong value of a field in a valid request; `undefined` leaves the field out. */
const wrong = (valid: object, field: string, message: RegExp, ...values: unknown[]): InvalidRow[] =>
  values.map(value => [`${field}: ${JSON.stringify(value) ?? "none"}`, { ...valid, [field]: value }, message]);
const NAME = '1 to 80 letters, digits, "_", "." or "-"';
/** An ID that the client chooses. */
const wrongName = (valid: object, field: string): InvalidRow[] => [
  ...wrong(valid, field, new RegExp(`^${field} must be a string$`), undefined, null, 5),
  ...wrong(valid, field, new RegExp(`^${field} must have ${NAME}$`), "", "a b", "a/b", "x".repeat(81)),
];
const wrongRevision = (valid: object, field = "expectedRevision", least = 0): InvalidRow[] =>
  wrong(valid, field, new RegExp(`^${field} must be a whole number`), undefined, null, "1", 1.5, least - 1);
/** What every method that changes a project refuses. */
const wrongChange = (valid: object): InvalidRow[] => [
  ...wrong(valid, "projectId", /^projectId is required$/, undefined),
  ...wrong(valid, "requestId", /^requestId must be a string$/, 5),
  ...wrong(valid, "later", /^Unknown field: later$/, null),
];

const invalidSearch = ({ projectId }: InvalidContext): InvalidRow[] => [
  ["params are a string", "x", /params must be an object/, { projectId }],
  ...wrong({ projectId }, "search", /^search must be a string$/, null, 5),
  ...wrong({ projectId }, "search", /^search must have at most 512 characters$/, "x".repeat(513)),
  ...wrong({ projectId }, "offset", /^offset must be a whole number$/, null, "0", 0.5, -1),
  ...wrong({ projectId }, "limit", /^limit must be a whole number from 1$/, null, "1", 0, 1.5),
  ...wrong({ projectId }, "limit", /^limit must be at most 100$/, 101),
  ...wrong({ projectId }, "serch", /^Unknown field: serch$/, "x"),
];
const invalidCitation = ({ projectId }: InvalidContext): InvalidRow[] => {
  const source = { citeKey: "s", title: "S" };
  const valid = { projectId, requestId: "r", citationId: "s", expectedRevision: 0, source };
  const of = (more: object) => ({ ...valid, source: { ...source, ...more } });
  return [
    ...wrongChange(valid),
    ...wrongName(valid, "citationId"),
    ...wrongRevision(valid),
    ...wrong(valid, "source", /^source: /, undefined, null, "s", []),
    ["no title", of({ title: undefined }), /^source\.title: /],
    ["an empty title", of({ title: "" }), /^source\.title: /],
    ["the key", of({ citeKey: "a b" }), /^source\.citeKey: /],
    ...["authors", "year", "journal", "doi", "url", "arxiv", "original", "resolvedBibTeX"].map((name): InvalidRow => [
      name,
      of({ [name]: 5 }),
      new RegExp(`^source\\.${name}: `),
    ]),
    ["an unknown field of the source", of({ publisher: "P" }), /^Unknown field: source\.publisher$/],
  ];
};
const ofCitation = ({ projectId }: InvalidContext) => wrongName({ projectId, citationId: "s" }, "citationId");
const invalidAttachment = ({ projectId }: InvalidContext): InvalidRow[] => {
  const valid = { projectId, attachmentId: "a", pdfDigest: "d" };
  return [
    ...wrong(valid, "attachmentId", /^attachmentId must be a string$/, undefined, ["a"]),
    ...wrong(valid, "pdfDigest", /^pdfDigest must be a string$/, undefined, null),
  ];
};

/** A valid request to a Zotero library with `fields`, and the rows for the library itself. */
const ofZotero = ({ projectId }: InvalidContext, fields: object = {}) => {
  const connection = { channel: "desktop", library: "users/0" };
  const valid = { projectId, connection, ...fields };
  const at = (more: object) => ({ ...connection, ...more });
  const rows: InvalidRow[] = [
    ...wrong(valid, "connection", /^connection must name a channel and a library$/, undefined, null, "users/0"),
    ...wrong(valid, "connection", /^connection\.channel must be desktop or web$/, at({ channel: "cloud" })),
    ...wrong(
      valid,
      "connection",
      /^connection\.library must be users\/ID or groups\/ID$/,
      at({ library: "users/0/x" }),
    ),
    ...wrong(valid, "connection", /^Unknown field: connection\.key$/, at({ key: "k" })),
    ...wrong(valid, "later", /^Unknown field: later$/, null),
  ];
  return { valid, rows };
};
const KEY = "ABCD2345";
const wrongKey = (valid: object, field: string, ...values: unknown[]): InvalidRow[] => [
  ...wrong(valid, field, new RegExp(`^${field} must be a string$`), null, 5, ...values),
  ...wrong(valid, field, new RegExp(`^${field} must have 8 capital letters or digits$`), "", "abcd2345", "../../ABCD"),
];
const invalidZoteroPage = (context: InvalidContext): InvalidRow[] => {
  const { valid, rows } = ofZotero(context);
  return [
    ...rows,
    ...wrong(valid, "query", /^query must be a string$/, 5),
    ...wrong(valid, "query", /^query must have at most 256 characters$/, "x".repeat(257)),
    ...wrong(valid, "start", /^start must be a whole number$/, "0", 0.5, -1),
    ...wrong(valid, "start", /^start must be at most 10 000 000$/, 10_000_001),
  ];
};
const invalidPlan = ({ projectId }: InvalidContext): InvalidRow[] => {
  const valid = { projectId, planId: "00000000-0000-4000-8000-000000000000" };
  return [
    ...wrong(valid, "planId", /^planId must be the ID of a preview$/, undefined, null, 5, "x"),
    ...wrong(valid, "later", /^Unknown field: later$/, null),
  ];
};

const wrongDocumentId = (valid: object): InvalidRow[] => [
  ...wrong(valid, "projectId", /^projectId is required$/, undefined),
  ...wrongName(valid, "manuscriptId"),
];
const ofDocument = ({ projectId }: InvalidContext) => wrongDocumentId({ projectId, manuscriptId: "m" });
/** A valid change of the document `m` with `fields`, and the rows for what every change of a document must name. */
const ofRevision = ({ projectId }: InvalidContext, fields: object = {}) => {
  const head = { manuscriptId: "m", expectedRevision: 1, baseDigest: "0".repeat(64) };
  const valid = { projectId, requestId: "r", ...head, ...fields };
  const rows: InvalidRow[] = [
    ...wrongChange(valid),
    ...wrongRevision(valid),
    ...wrong(valid, "baseDigest", /^baseDigest must be a string$/, undefined, null, 5),
  ];
  return { valid, rows: [...wrongName(valid, "manuscriptId"), ...rows], ofBoth: rows };
};
const onlyRevision = (context: InvalidContext) => ofRevision(context).rows;
const wrongDocument = (valid: { [name: string]: unknown; document?: object }): InvalidRow[] => {
  const of = (more: object) => ({ ...valid, document: { ...valid.document, ...more } });
  return [
    ...wrong(valid, "document", /^document: /, undefined, null, "x", []),
    ["no title", of({ title: undefined }), /^document\.title: /],
    ["a blank title", of({ title: " " }), /^document\.title: /],
    ["no text", of({ text: undefined }), /^document\.text: /],
    ["authors", of({ authors: 5 }), /^document\.authors: /],
    ["an unknown language", of({ language: "de" }), /^document\.language: /],
    ["an unknown template", of({ template: "nature" }), /^document\.template: /],
    ["an unknown field of the document", of({ abstract: "A" }), /^Unknown field: document\.abstract$/],
  ];
};
const DOCUMENT = { title: "T", text: "" };
const invalidUpdate = (context: InvalidContext): InvalidRow[] => {
  const { valid, rows } = ofRevision(context, { document: DOCUMENT });
  return [...rows, ...wrongDocument(valid)];
};
const BINDING = { key: "T", attemptId: "a", artifactId: "T" };
const wrongBinding = (valid: object): InvalidRow[] => {
  const of = (more: object) => ({ ...valid, binding: { ...BINDING, ...more } });
  return [
    ...wrong(valid, "binding", /^binding: /, undefined, null, "T"),
    ["no key", of({ key: undefined }), /^binding\.key: /],
    ["no attempt", of({ attemptId: "" }), /^binding\.attemptId: /],
    ["no artifact", of({ artifactId: undefined }), /^binding\.artifactId: /],
    ["digits", of({ digits: "2" }), /^binding\.digits: /],
    ["a metric", of({ metric: 5 }), /^binding\.metric: /],
    ["an unknown field of the binding", of({ value: "9 s" }), /^Unknown field: binding\.value$/],
  ];
};
const invalidKeys = (valid: object): InvalidRow[] => [
  ...wrongName(valid, "key").slice(1),
  ...wrong(valid, "keys", /^Name either key or keys$/, ["T"]),
  ...wrong({ ...valid, key: undefined }, "keys", /^Name either key or keys$/, undefined, null),
  ...wrong({ ...valid, key: undefined }, "keys", /^keys must be a list$/, "T"),
  ...wrong({ ...valid, key: undefined }, "keys", /^keys must name at least one result$/, []),
  ...wrong({ ...valid, key: undefined }, "keys", /^Each of keys must /, [5], ["T", "a b"]),
];
/** The rows of a method that a document and a fragment have. */
const ofBoth = (context: InvalidContext, document: object, fragment: object) => {
  const { valid, ofBoth: rows } = ofRevision(context, document);
  const older = { projectId: context.projectId, requestId: "r", fragmentId: "f", ...fragment };
  return {
    document: valid,
    fragment: older,
    rows: [
      ...rows,
      ...wrongName(valid, "manuscriptId").slice(1),
      ...wrongName(older, "fragmentId"),
      ...wrong(older, "manuscriptId", /^manuscriptId must /, null, "", 0, false),
      ...wrong(older, "expectedRevision", /^expectedRevision must be a whole number$/, "1", 0.5, -1),
      ...wrong(older, "later", /^Unknown field: later$/, null),
      ...wrong(older, "baseDigest", /^Unknown field: baseDigest$/, "x"),
      ...wrong(valid, "fragmentId", /^Unknown field: fragmentId$/, "f"),
    ] satisfies InvalidRow[],
  };
};
const invalidDecision = (context: InvalidContext): InvalidRow[] => {
  const { document, fragment, rows } = ofBoth(context, { key: "T" }, {});
  return [...rows, ...invalidKeys(document), ...wrong(fragment, "template", /^Unknown field: template$/, "{{result}}")];
};
const wrongFragmentText = (valid: object): InvalidRow[] => [
  ...wrong(valid, "template", /^template must be a string$/, 5),
  ...wrong(valid, "label", /^label must be a string$/, 5),
];
const invalidBranch = ({ projectId }: InvalidContext): InvalidRow[] => {
  const valid = { projectId, requestId: "r", from: "ep:h:1", nodeId: "n", title: "T", reason: "R" };
  return [
    ...wrongChange(valid),
    ...wrongName(valid, "nodeId"),
    ...wrong(valid, "from", /^from must be a string$/, undefined, null, 5),
    ...wrong(valid, "title", /^title must be a string$/, undefined, 5),
    ...wrong(valid, "title", /^title is required$/, ""),
    ...wrong(valid, "reason", /^reason is required$/, undefined, 5, " "),
  ];
};
const wrongFilters = (valid: object): InvalidRow[] => [
  ...wrong(valid, "kind", /^kind must be a string$/, 5),
  ...wrong(valid, "bindingId", /^bindingId must be a string$/, 5),
  ...wrong(valid, "kinds", /^Unknown field: kinds$/, "claim"),
];
const invalidNode = ({ projectId }: InvalidContext): InvalidRow[] => [
  ...wrong({ projectId }, "nodeId", /^nodeId must be a string$/, undefined, null, 5),
  ...wrongFilters({ projectId, nodeId: "n" }),
];
const invalidFragment = ({ projectId }: InvalidContext): InvalidRow[] => {
  const valid = { projectId, fragmentId: "f" };
  return [...wrongName(valid, "fragmentId"), ...wrong(valid, "manuscriptId", /^Unknown field: manuscriptId$/, "m")];
};
const wrongFragmentsExport = (valid: object): InvalidRow[] => [
  ...wrong(valid, "mode", /^mode must be draft or final$/, "last", 5),
  ...wrong(valid, "format", /^format must be markdown, latex or both$/, "pdf", 5),
  ...wrong(valid, "manuscriptId", /^manuscriptId must /, null, "", 5),
  ...wrong(valid, "mod", /^Unknown field: mod$/, "draft"),
];

/**
 * Requests that break the schema of their method in one place; without that they would succeed or change something (a plan
 * approval and a dispatch would also need a live session and a reviewer).
 * `fresh` is a directory that does not exist. A method in the map without rows does not compile.
 */
const INVALID: Record<RpcMethod, (c: InvalidContext) => InvalidRow[]> = {
  "host.ping": () => NO_OBJECT,
  "host.info": () => NO_OBJECT,
  "host.shutdown": () => NO_OBJECT,
  "host.projects.list": () => NO_OBJECT,
  "host.projects.open": ({ root, fresh }) => [
    ["params are an array", [root], /params must be an object/],
    ["no root", {}, /root path is required/],
    ["blank root", { root: " " }, /root path is required/],
    ["root", { root: [fresh] }, /root path is required/],
    ["mustExist", { root: fresh, mustExist: "true" }, /mustExist must be a boolean/],
    ["mustExist is a number", { root: fresh, mustExist: 1 }, /mustExist must be a boolean/],
    ["expectedProjectId", { root: fresh, expectedProjectId: 5 }, /expectedProjectId must be a string/],
    ["null expectedProjectId", { root: fresh, expectedProjectId: null }, /expectedProjectId must be a string/],
  ],
  "host.projects.close": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", {}, /projectId is required/],
    ["project", { projectId: [projectId] }, /projectId is required/],
    ["project in meta", { projectId }, /projectId is required/, { projectId: 5 }],
  ],
  "host.projects.trust.set": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { trusted: true }, /projectId is required/],
    ["no trusted", { projectId }, /trusted must be a boolean/],
    ["trusted as string", { projectId, trusted: "true" }, /trusted must be a boolean/],
    ["unknown field", { projectId, trusted: true, trust: true }, /^Unknown field: trust$/],
  ],
  "host.inbox.list": () => NO_OBJECT,
  "host.inbox.subscribe": () => NO_OBJECT,
  "project.inspect": onlyProjectRows,
  "host.sample.open": () => [
    ...NO_OBJECT,
    ["an unknown kind", { kind: "nope" }, /Unsupported sample project kind: nope/],
    ["kind", { kind: ["gallery"] }, /kind must be a string/],
    ["an empty progressId", { progressId: "" }, /progressId must be 1-64 characters of/],
    ["null progressId", { progressId: null }, /progressId must be 1-64 characters of/],
    ["rerun", { rerun: "no" }, /rerun must be a boolean/],
  ],
  "project.demo": onlyProjectRows,
  "project.export": ({ projectId, fresh }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { dest: fresh }, /projectId is required/],
    ["no path", { projectId }, /dest path is required/],
    ["a blank path", { projectId, dest: " " }, /dest path is required/],
    ["a path in a list", { projectId, dest: [fresh] }, /dest path is required/],
    ["a path that is a number", { projectId, dest: 5 }, /dest path is required/],
  ],
  "project.exportDirectory": ({ projectId, fresh }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { dest: fresh }, /projectId is required/],
    ["no path", { projectId }, /dest path is required/],
    ["an empty path", { projectId, dest: "" }, /dest path is required/],
    ["a path in a list", { projectId, dest: [fresh] }, /dest path is required/],
  ],
  "project.importDirectory": ({ root, fresh }) => [
    ...NO_OBJECT,
    ["no source", { dest: fresh }, /src path is required/],
    ["a blank source", { src: " ", dest: fresh }, /src path is required/],
    ["no path", { src: root }, /dest path is required/],
    ["an empty path", { src: root, dest: "" }, /dest path is required/],
    ["a path in a list", { src: root, dest: [fresh] }, /dest path is required/],
  ],
  "project.transfer.plan": () => [
    ...NO_OBJECT,
    ["no direction", {}, /direction|export|import/i],
    ["bad direction", { direction: "sync" }, /export|import/i],
    ["unknown field", { direction: "export", extraField: 1 }, /Unknown field: extraField/],
  ],
  "project.transfer.start": () => [
    ...NO_OBJECT,
    ["no planId", { planDigest: "a".repeat(64), requestId: "r1" }, /planId is required/],
    ["bad planDigest", { planId: "p1", planDigest: "not-sha", requestId: "r1" }, /planDigest|64|hex|sha/i],
    ["no requestId", { planId: "p1", planDigest: "a".repeat(64) }, /requestId is required/],
    [
      "bad verifyOnly",
      { planId: "p1", planDigest: "a".repeat(64), requestId: "r1", verifyOnly: "yes" },
      /verifyOnly must be a boolean/,
    ],
  ],
  "project.transfer.status": () => [
    ...NO_OBJECT,
    ["bad operationId", { operationId: 123 }, /operationId must be a string/],
    ["unknown field", { extraField: 1 }, /Unknown field: extraField/],
  ],
  "project.transfer.cancel": () => [
    ...NO_OBJECT,
    ["no operationId", {}, /operationId is required/],
    ["blank operationId", { operationId: " " }, /operationId is required/],
  ],
  "project.transfer.report": () => [
    ...NO_OBJECT,
    ["no operationId", {}, /operationId is required/],
    ["blank operationId", { operationId: " " }, /operationId is required/],
  ],
  "notebook.run": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing fields", { projectId }, /string|uuid/i],
  ],
  "notebook.runs": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing fields", { projectId }, /string|uuid/i],
  ],
  "notebook.result": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing fields", { projectId }, /string|uuid/i],
  ],
  "notebook.propose": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing fields", { projectId }, /string|uuid/i],
  ],
  "notebook.capture": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing fields", { projectId }, /string|uuid/i],
  ],
  "notebook.cancel": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing fields", { projectId }, /string|uuid/i],
  ],
  "environment.manage": ({ projectId }) => [
    ["missing command", { projectId }, /object/i],
    [
      "invalid engine",
      { projectId, command: { engine: "shell", operationId: projectId, action: { kind: "plan" } } },
      /invalid/i,
    ],
  ],
  "notebook.session": onlyProjectRows,
  "environment.list": onlyProjectRows,
  "notebook.history": onlyProjectRows,
  "notebook.read": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing fields", { projectId }, /string|uuid/i],
  ],
  "notebook.upload": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing fields", { projectId }, /string|uuid/i],
  ],
  "notebook.discard": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing fields", { projectId }, /string|uuid/i],
  ],
  "notebook.save": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing fields", { projectId }, /string|uuid/i],
  ],
  "project.notebook": () => NO_OBJECT,
  "journal.subscribe": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", {}, /projectId is required/],
    ["afterSequence as text", { projectId, afterSequence: "3" }, /afterSequence must be a number/],
    ["afterSequence", { projectId, afterSequence: true }, /afterSequence must be a number/],
    ["includeSnapshot", { projectId, includeSnapshot: "false" }, /includeSnapshot must be a boolean/],
    ["includeSnapshot as a number", { projectId, includeSnapshot: 1 }, /includeSnapshot must be a boolean/],
  ],
  "journal.receipt": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { requestId: "r" }, /projectId is required/],
    ["no request ID", { projectId }, /Missing request ID/],
    ["only the request ID in meta", {}, /Missing request ID/, { projectId, requestId: "r" }],
    ["a blank request ID", { projectId, requestId: " " }, /Missing request ID/],
    ["requestId", { projectId, requestId: ["r"] }, /Missing request ID/],
  ],
  "journal.verify": onlyProjectRows,
  "journal.unsubscribe": unsubscribeRows,
  "host.config.get": () => NO_OBJECT,
  "host.config.update": () => {
    const message = /Invalid host configuration patch/;
    const grant = { envRefs: ["A_KEY"], executableDigest: null, grantedAt: "x" };
    return [
      ...NO_OBJECT,
      ["a patch that is a text", { patch: "x" }, /patch must be an object/],
      ["a patch that is a list", { patch: [] }, /patch must be an object/],
      ["null patch", { patch: null, reviewerHarness: "codex" }, /patch must be an object/],
      ["expectedRevision", { patch: {}, expectedRevision: "0" }, /expectedRevision must be a number/],
      ["reviewerHarness", { patch: { reviewerHarness: null } }, message],
      ["flat", { reviewerHarness: 5 }, message],
      ["full as the default", { patch: { defaultPermissionMode: "full" } }, /'full' cannot be set/],
      ["a ceiling in a list", { patch: { maxPermissionCeiling: ["full"] } }, message],
      ["requirePlanGateForMutating", { patch: { requirePlanGateForMutating: "false" } }, message],
      ["languages", { patch: { languages: { ui: "de" } } }, message],
      ["a model", { patch: { profileModelDefaults: { kimi: { enabled: 1 } } } }, message],
      ["a key", { patch: { profileCredentialGrants: { "acp:x": { ...grant, envRefs: ["A=1"] } } } }, message],
      ["a digest", { patch: { profileCredentialGrants: { "acp:x": { ...grant, argumentsDigest: "x" } } } }, message],
    ];
  },
  "host.config.migrateLocalStorage": () => [
    ...NO_OBJECT,
    ["reviewerHarness", { reviewerHarness: 5 }, /reviewerHarness must be a string/],
    ["a long reviewerHarness", { reviewerHarness: "x".repeat(129) }, /Invalid localStorage migration payload/],
    ["reviewerModelPin", { reviewerModelPin: ["m"] }, /reviewerModelPin must be a string/],
    ["uiLang", { uiLang: 5 }, /uiLang must be a string/],
    ["agentLang", { agentLang: 5 }, /agentLang must be a string/],
    ["manuscriptLang", { manuscriptLang: 5 }, /manuscriptLang must be a string/],
    ["languages", { languages: "ru" }, /languages must be an object/],
    ["a language", { languages: { ui: ["ru"] } }, /languages.ui must be a string/],
  ],
  "host.config.subscribe": () => NO_OBJECT,
  "host.config.unsubscribe": () => [...NO_OBJECT, ["streamId", { streamId: 5 }, /streamId must be a string/]],
  "keychain.status": () => NO_OBJECT,
  "keychain.setLocal": () => {
    const valid = { envRef: "A_KEY", value: "v" };
    return [
      ...NO_OBJECT,
      ["no name", { ...valid, envRef: undefined }, /envRef must be the name of an environment variable/],
      ["envRef", { ...valid, envRef: ["A_KEY"] }, /envRef must be the name of an environment variable/],
      ["envRef is no name", { ...valid, envRef: "A=1" }, /envRef must be the name of an environment variable/],
      ["no value", { ...valid, value: undefined }, /Secret value must be non-empty/],
      ["value", { ...valid, value: ["v"] }, /Secret value must be non-empty/],
      ["blank value", { ...valid, value: " " }, /Secret value must be non-empty/],
    ];
  },
  "keychain.deleteLocal": () => [
    ...NO_OBJECT,
    ["no name", {}, /envRef must be the name of an environment variable/],
    ["envRef", { envRef: ["A_KEY"] }, /envRef must be the name of an environment variable/],
  ],
  "harness.catalog.list": () => NO_OBJECT,
  "harness.profile.register": () => {
    const valid = { id: "acp:x", name: "X", executable: "x" };
    return [
      ...NO_OBJECT,
      ["no profile", {}, /Custom ACP profile id must match/],
      ["profile", { profile: [valid] }, /Expected a custom ACP profile object/],
      ["flat, id", { ...valid, id: "codex" }, /Custom ACP profile id must match/],
      ["id", { profile: { ...valid, id: ["acp:x"] } }, /Custom ACP profile id must match/],
      ["name", { profile: { ...valid, name: " " } }, /Invalid profile name/],
      ["executable", { profile: { ...valid, executable: "../x" } }, /Executable must be a command name/],
      ["arguments", { profile: { ...valid, arguments: "x" } }, /arguments must be an array/],
      ["envRefs", { profile: { ...valid, envRefs: ["A=1"] } }, /envRefs must be an array/],
      ["nativeBinary", { profile: { ...valid, nativeBinary: 5 } }, /Invalid nativeBinary/],
      ["tier", { profile: { ...valid, tier: "x" } }, /Invalid support tier/],
    ];
  },
  "harness.profile.remove": () => [
    ...NO_OBJECT,
    ["no profile", {}, /profileId is required/],
    ["profileId", { profileId: ["acp:x"] }, /profileId is required/],
    ["built-in", { profileId: "codex" }, /Cannot remove built-in profile/],
  ],
  "harness.profile.revokeGrant": () => [
    ...NO_OBJECT,
    ["no profile", {}, /profileId is required/],
    ["profileId", { profileId: ["acp:x"] }, /profileId is required/],
  ],
  "harness.profile.probe": () => [
    ...NO_OBJECT,
    ["profileId", { profileId: ["codex"] }, /profileId must be a string/],
    ["checkVersion", { checkVersion: "no" }, /checkVersion must be a boolean/],
  ],
  "harness.diagnostics.list": () => NO_OBJECT,
  "harness.conformance.run": () => [
    ...NO_OBJECT,
    ["no profile", {}, /profileId is required/],
    ["profileId", { profileId: ["codex"] }, /profileId is required/],
    ["useProfileExecutable", { profileId: "codex", useProfileExecutable: 1 }, /must be a boolean/],
    ["timeoutMs", { profileId: "codex", timeoutMs: "5000" }, /timeoutMs must be a number/],
  ],
  "harness.live.probe": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { profileId: "codex" }, /projectId is required/],
    ["no profile", { projectId }, /profileId is required/],
    ["profileId", { projectId, profileId: ["codex"] }, /profileId is required/],
    ["model", { projectId, profileId: "codex", model: 5 }, /model must be a string/],
  ],
  "harness.models.resetHealth": () => [
    ...NO_OBJECT,
    ["no profile", {}, /profileId is required/],
    ["empty profile", { profileId: "" }, /profileId is required/],
    ["profileId", { profileId: ["codex"] }, /profileId is required/],
  ],
  "harness.models.list": () => [
    ...NO_OBJECT,
    ["profileId", { profileId: ["codex"] }, /profileId must be a string/],
    ["refresh", { profileId: "codex", refresh: 1 }, /refresh must be a boolean/],
    ["timeoutMs", { profileId: "codex", timeoutMs: "250" }, /timeoutMs must be a number/],
  ],
  "harness.approval.list": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", {}, /projectId is required/],
    ["threadId", { projectId, threadId: 5 }, /threadId must be a string/],
    ["sessionId", { projectId, sessionId: { id: "s1" } }, /sessionId must be a string/],
  ],
  "harness.approval.decide": ({ projectId }) => {
    const valid = { projectId, approvalId: "a0", decision: "deny" };
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { ...valid, projectId: undefined }, /projectId is required/],
      ["no approval", { ...valid, approvalId: undefined }, /approvalId is required/],
      ["approval", { ...valid, approvalId: ["a0"] }, /approvalId is required/],
      ["no decision", { ...valid, decision: undefined }, /Invalid approval decision/],
      ["decision", { ...valid, decision: "allow" }, /Invalid approval decision/],
      ["reason", { ...valid, reason: { x: 1 } }, /reason must be a string/],
      ["requestId", { ...valid, requestId: 5 }, /requestId must be a string/],
      ["requestId in meta", valid, /requestId must be a string/, { requestId: { q: 1 } }],
    ];
  },
  "harness.events.subscribe": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", {}, /projectId is required/],
    ["sessionId", { projectId, sessionId: 5 }, /sessionId must be a string/],
  ],
  "harness.events.unsubscribe": unsubscribeRows,
  "harness.wire.unsubscribe": unsubscribeRows,
  "harness.session.start": ({ projectId }) => {
    const valid = { projectId, profileId: "acp:mock" };
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { profileId: "acp:mock" }, /projectId is required/],
      ["no profile", { projectId }, /profileId is required/],
      ["profile", { ...valid, profileId: ["acp:mock"] }, /profileId is required/],
      ["requestId", { ...valid, requestId: 5 }, /requestId must be a string/],
      ["sessionId", { ...valid, sessionId: 5 }, /sessionId must be a string/],
      ["threadId", { ...valid, threadId: 5 }, /threadId must be a string/],
      ["model", { ...valid, model: 5 }, /model must be a string/],
      [
        "permissionMode",
        { ...valid, permissionMode: "Supervised" },
        /permissionMode must be one of: supervised, auto-/,
      ],
      ["empty permissionMode", { ...valid, permissionMode: "" }, /permissionMode must be one of/],
      ["parentSessionId", { ...valid, parentSessionId: 0 }, /parentSessionId must be a string/],
      ["empty parentSessionId", { ...valid, parentSessionId: "" }, /parentSessionId must not be empty/],
      ["cwd", { ...valid, cwd: 5 }, /cwd must be a string/],
      ["empty cwd", { ...valid, cwd: "" }, /cwd must not be empty/],
      ["allowUnverifiedAuth", { ...valid, allowUnverifiedAuth: "false" }, /allowUnverifiedAuth must be a boolean/],
      ["resumeThreadId", { ...valid, resumeThreadId: 5 }, /resumeThreadId must be a string/],
      ["isBlindReview", { ...valid, isBlindReview: true }, /Only the host starts a blind reviewer/],
      ["a misspelled mode", { ...valid, permisionMode: "supervised" }, /^Unknown field: permisionMode$/],
      [
        "two unknown fields",
        { ...valid, "permission-mode": "auto", later: 1 },
        /^Unknown field: permission-mode, later$/,
      ],
    ];
  },
  "harness.session.list": onlyProjectRows,
  "harness.session.close": sessionRows,
  "thread.list": context => [
    ...onlyProjectRows(context),
    ["includeArchived", { projectId: context.projectId, includeArchived: "no" }, /includeArchived must be a boolean/],
  ],
  "thread.history": threadRows,
  "thread.create": context => [
    ...onlyProjectRows(context),
    ["title", { projectId: context.projectId, title: 5 }, /title must be a string/],
  ],
  "thread.update": context => {
    const valid = { projectId: context.projectId, threadId: "thread-a" };
    return [
      ...threadRows(context),
      ["title", { ...valid, title: 5 }, /title must be a string/],
      ["items", { ...valid, items: "m1" }, /items must be a list/],
      ["null for what changed", { ...valid, items: [], changed: null }, /changed must be an array of item IDs/],
      ["what changed", { ...valid, items: [], changed: ["m1", 5] }, /changed must be an array of item IDs/],
    ];
  },
  "thread.archive": threadRows,
  "thread.restore": threadRows,
  "harness.turn.send": turnRows,
  "harness.turn.queue": turnRows,
  "harness.turn.steer": turnRows,
  "harness.turn.unqueue": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { sessionId: "s1", turnId: "t1" }, /projectId is required/],
    ["no session", { projectId, turnId: "t1" }, /sessionId is required/],
    ["no turn", { projectId, sessionId: "s1" }, /turnId is required/],
    ["turn", { projectId, sessionId: "s1", turnId: ["t1"] }, /turnId is required/],
  ],
  "harness.turn.interrupt": cancelRows,
  "harness.turn.cancel": cancelRows,
  "harness.lease.acquire": sessionRows,
  "harness.lease.release": sessionRows,
  "harness.wire.read": context => [
    ...sessionRows(context),
    ["afterSeq", { projectId: context.projectId, sessionId: "s1", afterSeq: "x" }, /afterSeq must be a number/],
    ["limit", { projectId: context.projectId, sessionId: "s1", limit: true }, /limit must be a number/],
  ],
  "harness.wire.subscribe": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", {}, /projectId is required/],
    ["sessionId", { projectId, sessionId: 5 }, /sessionId must be a string/],
  ],
  "harness.plan.list": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", {}, /projectId is required/],
    ["threadId", { projectId, threadId: 5 }, /threadId must be a string/],
    ["sessionId", { projectId, sessionId: { id: "s1" } }, /sessionId must be a string/],
  ],
  "harness.plan.approve": ({ projectId }) => {
    const valid = { projectId, planId: "p0" };
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { planId: "p0" }, /projectId is required/],
      ["no plan", { projectId }, /planId is required/],
      ["plan", { ...valid, planId: ["p0"] }, /planId is required/],
      ["sessionId", { ...valid, sessionId: ["s1"] }, /sessionId must be a string/],
      ["expectedRevision", { ...valid, expectedRevision: "1" }, /expectedRevision must be a number/],
      ["expectedDigest", { ...valid, expectedDigest: { x: 1 } }, /expectedDigest must be a string/],
      ["approvedBy", { ...valid, approvedBy: 5 }, /approvedBy must be a string/],
      ["reason", { ...valid, reason: 5 }, /reason must be a string/],
    ];
  },
  "harness.plan.reject": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { planId: "p0" }, /projectId is required/],
    ["no plan", { projectId }, /planId is required/],
    ["plan", { projectId, planId: ["p0"] }, /planId is required/],
    ["reason", { projectId, planId: "p0", reason: 5 }, /reason must be a string/],
  ],
  "harness.plan.revise": ({ projectId }) => {
    const valid = { projectId, planId: "p0", steps: STEPS };
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { ...valid, projectId: undefined }, /projectId is required/],
      ["plan", { ...valid, planId: ["p0"] }, /planId is required/],
      ["no steps", { ...valid, steps: undefined }, /at least one step/],
      ["empty steps", { ...valid, steps: [] }, /at least one step/],
      ["a step", { ...valid, steps: ["Change k"] }, /Each step must be an object/],
      ["step id", { ...valid, steps: [{ id: 1 }] }, /step id must be a string/],
      ["step description", { ...valid, steps: [{ description: 5 }] }, /step description must be a string/],
      ["step targetFiles", { ...valid, steps: [{ targetFiles: "a.py" }] }, /targetFiles must be a list of strings/],
      ["an entry of targetFiles", { ...valid, steps: [{ targetFiles: [5] }] }, /targetFiles entry must be a string/],
      ["summary", { ...valid, summary: 5 }, /summary must be a string/],
      ["title", { ...valid, title: ["x"] }, /title must be a string/],
    ];
  },
  "review.submit": ({ projectId, target }) => {
    const valid = {
      projectId,
      requestId: "q0",
      bindingId: "oscillator.period",
      candidate: "R0",
      decision: "Rejected",
      expectedAccepted: null,
      expectedTarget: target,
      reason: "NaN",
    };
    const message = /Invalid binding review fields/;
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { ...valid, projectId: undefined }, /projectId is required/],
      ["project in params", { ...valid, projectId: 5 }, message, { projectId }],
      ["no request ID", { ...valid, requestId: undefined }, message],
      ["request ID", { ...valid, requestId: { q: 1 } }, message],
      ["request ID in params", { ...valid, requestId: 5 }, message, { requestId: "q0" }],
      ["binding", { ...valid, bindingId: "A B" }, message],
      ["candidate", { ...valid, candidate: ["R0"] }, message],
      ["decision", { ...valid, decision: "rejected" }, message],
      ["no expectedAccepted", { ...valid, expectedAccepted: undefined }, message],
      ["expectedTarget", { ...valid, expectedTarget: 5 }, message],
      ["a rejection without a reason", { ...valid, reason: undefined }, message],
      ["a reason to accept", { ...valid, decision: "Accepted" }, message],
      ["unknown field", { ...valid, later: 1 }, /^Unknown field: later$/],
    ];
  },
  "review.withdraw": ({ projectId, target }) => {
    const valid = {
      projectId,
      requestId: "q0",
      bindingId: "oscillator.period",
      candidate: "R0",
      withdrawnEventId: "event",
      expectedAccepted: null,
      expectedTarget: target,
      reason: "Wrong solver",
    };
    const message = /Invalid review withdrawal fields/;
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { ...valid, projectId: undefined }, /projectId is required/],
      ["no request ID", { ...valid, requestId: undefined }, message],
      ["binding", { ...valid, bindingId: "A B" }, message],
      ["candidate", { ...valid, candidate: ["R0"] }, message],
      ["no withdrawnEventId", { ...valid, withdrawnEventId: undefined }, message],
      ["withdrawnEventId", { ...valid, withdrawnEventId: " " }, message],
      ["no expectedAccepted", { ...valid, expectedAccepted: undefined }, message],
      ["expectedTarget", { ...valid, expectedTarget: 5 }, message],
      ["no reason", { ...valid, reason: undefined }, message],
      ["a blank reason", { ...valid, reason: " " }, message],
      ["a reason over the limit", { ...valid, reason: "x".repeat(2049) }, message],
      ["a decision", { ...valid, decision: "Rejected" }, /^Unknown field: decision$/],
    ];
  },
  "review.record": ({ projectId }) => {
    const valid = {
      projectId,
      reviewId: "r1",
      attempt: "R0",
      reviewerProfileId: "human",
      verdict: "approve",
      summary: "Not stored",
    };
    const entry = { objectionId: "n1", severity: "note", category: "units", summary: "Unit" };
    const message = /Invalid AdversarialReview payload/;
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { ...valid, projectId: undefined }, /projectId is required/],
      ["a forged dispatch", { ...valid, origin: "harness_dispatch" }, /cannot assert origin 'harness_dispatch'/],
      ["requestId", { ...valid, requestId: 5 }, message],
      ["requestId in meta", valid, message, { requestId: { q: 1 } }],
      ["no review ID", { ...valid, reviewId: undefined }, message],
      ["attempt", { ...valid, attempt: ["R0"] }, message],
      ["binding", { ...valid, bindingId: "A B" }, message],
      ["blank reviewer", { ...valid, reviewerProfileId: " " }, message],
      ["reviewerModel", { ...valid, reviewerModel: 5 }, message],
      ["requestedModel", { ...valid, requestedModel: 5 }, message],
      ["resolvedModel", { ...valid, resolvedModel: 5 }, message],
      ["modelSelectionVerified", { ...valid, modelSelectionVerified: "true" }, message],
      ["reviewerSessionId", { ...valid, reviewerSessionId: 5 }, message],
      ["reviewerTurnId", { ...valid, reviewerTurnId: 5 }, message],
      ["evidencePacketDigest", { ...valid, evidencePacketDigest: "x" }, message],
      ["verdict", { ...valid, verdict: "ok" }, message],
      ["no summary", { ...valid, summary: undefined }, message],
      ["blank summary", { ...valid, summary: " " }, message],
      ["evidenceDigests", { ...valid, evidenceDigests: ["x"] }, message],
      ["objections", { ...valid, objections: [{ ...entry, severity: "x" }] }, message],
    ];
  },
  "review.packet.preview": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { attempt: "R0" }, /projectId is required/],
    ["no attempt", { projectId }, /attempt is required/],
    ["attempt", { projectId, attempt: ["R0"] }, /attempt is required/],
    ["bindingId", { projectId, attempt: "R0", bindingId: 5 }, /bindingId must be a string/],
  ],
  "review.dispatch": ({ projectId }) => {
    const valid = { projectId, attempt: "R0", reviewerProfileId: "kimi" };
    const message = /Invalid review.dispatch fields/;
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { ...valid, projectId: undefined }, /projectId is required/],
      ["requestId", { ...valid, requestId: 5 }, message],
      ["no attempt", { ...valid, attempt: undefined }, message],
      ["binding", { ...valid, bindingId: "A B" }, message],
      ["reviewer", { ...valid, reviewerProfileId: ["kimi"] }, message],
      ["model", { ...valid, reviewerModel: 5 }, message],
      ["expectedPacketDigest", { ...valid, expectedPacketDigest: "x" }, message],
      ["testDirective", { ...valid, testDirective: 5 }, message],
    ];
  },
  "review.objection.decide": ({ projectId }) => {
    const valid = { projectId, reviewId: "rev-0", objectionId: "o0", status: "waived", reason: "Known" };
    const message = /Invalid ObjectionDecided payload/;
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { ...valid, projectId: undefined }, /projectId is required/],
      ["requestId", { ...valid, requestId: 5 }, message],
      ["requestId in meta", valid, message, { requestId: { q: 1 } }],
      ["objection", { ...valid, objectionId: ["o0"] }, message],
      ["no review", { ...valid, reviewId: undefined }, message],
      ["status", { ...valid, status: "open" }, message],
      ["reason", { ...valid, reason: 5 }, message],
      ["blank reason", { ...valid, reason: " " }, message],
      ["blank resolvedByAttempt", { ...valid, resolvedByAttempt: " " }, message],
      ["resolvedByAttempt", { ...valid, resolvedByAttempt: ["R1"] }, message],
    ];
  },
  "exec.run.start": ({ projectId, root }) => {
    const spec = { attemptId: "x1", requestId: "x1", entrypointPath: "a.py" };
    const start = (more: object, params = {}) => ({ projectId, spec: { ...spec, ...more }, ...params });
    const grant = (label: string, value: unknown, message: RegExp): InvalidRow => [
      `grant: ${label}`,
      start({ grant: value }),
      message,
    ];
    const limits: InvalidRow[] = [
      ...outside("timeoutMs", 100, 600_000),
      ...outside("maxMemoryMiB", 32, 65_536),
      ...outside("maxProcesses", 1, 512),
      ...outside("maxOutputBytes", 256, 64 * 1024 * 1024),
    ].map(([name, value]) => grant(`${name} ${JSON.stringify(value)}`, { [name]: value }, new RegExp(`^${name} `)));
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { spec }, /projectId is required/],
      ["no spec", { projectId }, /attemptId and requestId are required/],
      ["spec", { projectId, spec: [spec] }, /Expected a script run specification/],
      ["workspaceRoot", start({}, { workspaceRoot: [root] }), /workspaceRoot must be a string/],
      ["empty workspaceRoot", start({}, { workspaceRoot: "" }), /workspaceRoot must not be empty/],
      ["attemptId", start({ attemptId: 5 }), /attemptId and requestId are required/],
      ["attemptId leaves the folder", start({ attemptId: "../x" }), /unsupported characters/],
      ["requestId", start({ requestId: { q: 1 } }), /attemptId and requestId are required/],
      ["requestId only in meta", start({ requestId: undefined }), /are required/, { requestId: "x1" }],
      ["flat, requestId", { ...spec, projectId, requestId: 5 }, /attemptId and requestId are required/],
      ["flat, grant", { ...spec, projectId, grant: 5 }, /Invalid sandbox grant/],
      ["entrypointPath", start({ entrypointPath: ["a.py"] }), /Invalid relative path/],
      ["entrypointPath outside", start({ entrypointPath: "../a.py" }), /Path traversal/],
      ["inputPaths", start({ inputPaths: "a.py" }), /inputPaths must be an array/],
      ["an entry of inputPaths", start({ inputPaths: [5] }), /Invalid relative path/],
      ["args", start({ args: "x" }), /args must be an array of strings/],
      ["an entry of args", start({ args: [5] }), /args must be an array of strings/],
      ["runtime", start({ runtime: "ruby" }), /Unsupported script runtime/],
      grant("text", "deny", /Invalid sandbox grant/),
      grant("false", false, /Invalid sandbox grant/),
      grant("misspelled field", { requiredControl: ["net-deny"] }, /Unknown sandbox grant field: requiredControl$/),
      grant("network", { network: "allow" }, /network policy/),
      ...limits,
      grant("allowEnv", { allowEnv: ["A=1"] }, /allowEnv/),
      grant("requireOsSandbox", { requireOsSandbox: "false" }, /requireOsSandbox must be boolean/),
      grant("requiredControls", { requiredControls: ["net-deny", "x"] }, /requiredControls/),
    ];
  },
  "exec.run.status": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { attemptId: "R0" }, /projectId is required/],
    ["no attempt", { projectId }, /attemptId is required/],
    ["attempt", { projectId, attemptId: ["R0"] }, /attemptId is required/],
  ],
  "exec.run.logs": ({ projectId }) => {
    const valid = { projectId, attemptId: "R0" };
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { attemptId: "R0" }, /projectId is required/],
      ["attempt", { ...valid, attemptId: ["R0"] }, /attemptId is required/],
      ["stream", { ...valid, stream: "stdin" }, /Stream must be stdout or stderr/],
      ["byteOffset", { ...valid, byteOffset: "3" }, /byteOffset must be a number/],
      ["negative byteOffset", { ...valid, byteOffset: -1 }, /Invalid byteOffset/],
      ["maxBytes", { ...valid, maxBytes: true }, /maxBytes must be a number/],
      ["maxBytes out of range", { ...valid, maxBytes: 0 }, /Invalid maxBytes/],
    ];
  },
  "exec.run.cancel": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { attemptId: "R0" }, /projectId is required/],
    ["no attempt", { projectId }, /attemptId is required/],
    ["attempt", { projectId, attemptId: ["R0"] }, /attemptId is required/],
  ],
  "exec.sandbox.probe": onlyProjectRows,
  "jobs.load": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", {}, /projectId is required/],
    ["count", { projectId, count: "abc" }, /count must be a number/],
    ["an empty count", { projectId, count: "" }, /count must be a number/],
    ["delay", { projectId, delay: true }, /delay must be a number/],
  ],
  "jobs.status": onlyProjectRows,
  "jobs.lines": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { jobId: "j" }, /projectId is required/],
    ["no job", { projectId }, /jobId is required/],
    ["job", { projectId, jobId: ["j"] }, /jobId is required/],
    ["from", { projectId, jobId: "j", from: "abc" }, /from must be a number/],
    ["limit", { projectId, jobId: "j", limit: [5] }, /limit must be a number/],
  ],
  "jobs.cancel": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { jobId: "j" }, /projectId is required/],
    ["no job", { projectId }, /jobId is required/],
    ["job", { projectId, jobId: 5 }, /jobId is required/],
  ],
  "workspace.files.list": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", {}, /projectId is required/],
    ["dir", { projectId, dir: [".adept"] }, /dir must be a string/],
  ],
  "workspace.files.read": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { path: "a.py" }, /projectId is required/],
    ["no path", { projectId }, /File path is required/],
    ["a path in a list", { projectId, path: ["a.py"] }, /File path is required/],
    ["a path that is a number", { projectId, path: 5 }, /File path is required/],
  ],
  "workspace.git.status": onlyProjectRows,
  "skill.library": ({ projectId }) => [
    ["missing command", { projectId }, /object/i],
    ["invalid review", { projectId, command: { kind: "activate", reviewDigest: "short" } }, /invalid|sha|digest/i],
  ],
  "skill.list": onlyProjectRows,
  "skill.policies": onlyProjectRows,
  "skill.policy": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing policy", { projectId }, /string|uuid/i],
  ],
  "skill.copy": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing pin", { projectId }, /string|uuid/i],
  ],
  "skill.pins": onlyProjectRows,
  "worktree.git.preview": ({ projectId }) => [["bad id", { projectId, worktreeId: "no" }, /uuid/i]],
  "worktree.git.confirm": ({ projectId }) => [["bad id", { projectId, worktreeId: "no" }, /uuid/i]],
  "worktree.preview": onlyProjectRows,
  "worktree.checkpoints": onlyProjectRows,
  "worktree.apply": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["bad id", { projectId, requestId: "x", worktreeId: "../" }, /uuid/i],
  ],
  "worktree.restore": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["bad checkpoint", { projectId, requestId: "x", checkpointId: "../" }, /uuid/i],
  ],
  "worktree.diff": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["invalid worktree", { projectId, worktreeId: "../other" }, /uuid/i],
  ],
  "worktree.remove": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing snapshot", { projectId }, /string|uuid/i],
  ],
  "worktree.list": onlyProjectRows,
  "worktree.create": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing review", { projectId, requestId: "new" }, /reviewDigest|string/i],
  ],
  "science.lean.check": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing proof", { projectId }, /string|attemptId|uuid/i],
  ],
  "science.lean.latest": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing proof", { projectId }, /string|attemptId/i],
  ],
  "skill.runUnits": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    [
      "missing input",
      { projectId, requestId: "run", pinEventId: "f13b80c5-bf33-4c4b-a260-5b5e16dcf33e" },
      /input|object/i,
    ],
  ],
  "skill.pin": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["missing pin", { projectId, requestId: "pin", expectedEventId: null }, /pin|object/i],
  ],
  "workspace.diff.turn": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", {}, /projectId is required/],
    ["path", { projectId, path: ["a.py"] }, /path must be a string/],
  ],
  "terminal.open": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", {}, /projectId is required/],
    ["cwd", { projectId, cwd: 5 }, /cwd must be a string/],
    ["cols", { projectId, cols: "100" }, /cols must be a number/],
    ["rows", { projectId, rows: [24] }, /rows must be a number/],
  ],
  "terminal.list": onlyProjectRows,
  "terminal.input": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { terminalId: "t", data: "x" }, /projectId is required/],
    ["no terminal", { projectId, data: "x" }, /terminalId is required/],
    ["terminal", { projectId, terminalId: ["t"], data: "x" }, /terminalId is required/],
    ["no data", { projectId, terminalId: "t" }, /data must be a string/],
    ["data", { projectId, terminalId: "t", data: 5 }, /data must be a string/],
  ],
  "terminal.resize": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { terminalId: "t" }, /projectId is required/],
    ["no terminal", { projectId }, /terminalId is required/],
    ["cols", { projectId, terminalId: "t", cols: "wide" }, /cols must be a number/],
    ["rows", { projectId, terminalId: "t", rows: true }, /rows must be a number/],
  ],
  "terminal.close": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { terminalId: "t" }, /projectId is required/],
    ["no terminal", { projectId }, /terminalId is required/],
    ["terminal", { projectId, terminalId: 5 }, /terminalId is required/],
  ],
  "terminal.subscribe": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", {}, /projectId is required/],
    ["terminal", { projectId, terminalId: 5 }, /terminalId must be a string/],
  ],
  "terminal.unsubscribe": unsubscribeRows,
  "graph.artifacts.list": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", {}, /projectId is required/],
    ["attemptId", { projectId, attemptId: 5 }, /attemptId must be a string/],
    ...["abc", "", "NaN", true, [5], {}].map((offset): InvalidRow => [
      `offset ${JSON.stringify(offset)}`,
      { projectId, offset },
      /offset must be a number/,
    ]),
  ],
  "graph.artifact.describe": artifactRows,
  "graph.artifact.lineage": artifactRows,
  "graph.artifact.get": ({ projectId }) => {
    const valid = { projectId, attemptId: "R0", artifactId: "T" };
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { ...valid, projectId: undefined }, /projectId is required/],
      ["no attempt", { ...valid, attemptId: undefined }, /attemptId must be a string/],
      ["artifact", { ...valid, artifactId: 5 }, /artifactId must be a string/],
      ["part", { ...valid, part: ["content"] }, /part must be a string/],
      ["null digest", { ...valid, expectedDigest: null }, /expectedDigest must be a string/],
      ["offset as text", { ...valid, offset: "0" }, /offset must be a number/],
      ["negative offset", { ...valid, offset: -1 }, /Invalid byte range or encoding/],
      ["length as text", { ...valid, length: "5" }, /length must be a number/],
      ["length 0", { ...valid, length: 0 }, /Invalid byte range or encoding/],
      ["encoding", { ...valid, encoding: "latin1" }, /encoding must be base64 or utf8/],
    ];
  },
  "project.evidence": evidenceRows,
  "graph.evidence.get": evidenceRows,
  "graph.scope.update": ({ projectId }) => [["missing request", { projectId }, /requestId is required/]],
  "graph.impact": ({ projectId }) => {
    const nodeId = "attempt:R0";
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { nodeId }, /projectId is required/],
      ["no node", { projectId }, /nodeId is required/],
      ["empty node", { projectId, nodeId: "" }, /nodeId is required/],
      ["node", { projectId, nodeId: [nodeId] }, /nodeId is required/],
      ["long node", { projectId, nodeId: "x".repeat(1025) }, /nodeId must have at most 1024 characters/],
      ["an unknown field", { projectId, nodeId, more: 1 }, /^Unknown field: more$/],
      ["an unknown node", { projectId, nodeId: "none" }, /Unknown graph node/],
    ];
  },
  "graph.snapshot": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", {}, /projectId is required/],
  ],
  "graph.query": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", {}, /projectId is required/],
    ...["kind", "freshness", "status", "bindingId"].flatMap(name =>
      [5, false, ["attempt"]].map((value): InvalidRow => [
        `${name} ${JSON.stringify(value)}`,
        { projectId, [name]: value },
        new RegExp(`^${name} must be a string$`),
      ]),
    ),
  ],
  "graph.node.get": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { nodeId: "attempt:R0" }, /projectId is required/],
    ["no node", { projectId }, /nodeId is required/],
    ["node", { projectId, nodeId: ["attempt:R0"] }, /nodeId is required/],
    ["an unknown node", { projectId, nodeId: "none" }, /Unknown graph node: none/],
  ],
  "graph.lineage.get": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { nodeId: "R0" }, /projectId is required/],
    ["no start", { projectId }, /nodeId is required/],
    ["empty start", { projectId, nodeId: "", attemptId: "" }, /nodeId is required/],
    ["start", { projectId, nodeId: ["R0"] }, /nodeId is required/],
  ],
  "graph.compare": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { leftId: "R0", rightId: "R1" }, /projectId is required/],
    ["no left side", { projectId, rightId: "R1" }, /leftId is required/],
    ["no right side", { projectId, leftId: "R0" }, /rightId is required/],
    ["right side", { projectId, leftId: "R0", rightId: ["R1"] }, /rightId is required/],
  ],
  "science.env": () => [...NO_OBJECT, ["an unknown field", { later: 1 }, /^Unknown field: later$/]],
  "science.cas.verify": () => {
    const oscillator = { mode: "oscillator", massKg: 1, stiffnessNm: 9 };
    const identity = { lhs: "x", rhs: "x" };
    return [
      ...NO_OBJECT,
      ["mode", { ...identity, mode: 5 }, /mode must be a string/],
      ...["massKg", "stiffnessNm", "displacementM", "velocityMs"].flatMap(name =>
        [null, "abc", "", "NaN", "Infinity", true, [2], {}].map((value): InvalidRow => [
          `${name} ${JSON.stringify(value)}`,
          { ...oscillator, [name]: value },
          new RegExp(`^${name} must be a number$`),
        ]),
      ),
      ["no lhs", { rhs: "x" }, /lhs is required/],
      ["no rhs", { lhs: "x" }, /rhs is required/],
      ["another mode", { mode: "oscilator" }, /lhs is required/],
      ["a misspelled mode", { mode: "oscilator", massKg: 1 }, /^Only the mode "oscillator" uses massKg$/],
      ...[
        ["massKg", 1],
        ["stiffnessNm", 9],
        ["displacementM", 0],
        ["velocityMs", 0],
      ].flatMap(([name, value]) =>
        [undefined, null, "identity"].map((mode): InvalidRow => [
          `${name} with the mode ${mode}`,
          { ...identity, mode, [name!]: value },
          new RegExp(`^Only the mode "oscillator" uses ${name}$`),
        ]),
      ),
      ...Object.entries({ lhs: "", rhs: 0, symbols: [], assumptions: {} }).map(([name, value]): InvalidRow => [
        `${name} with the oscillator`,
        { ...oscillator, [name]: value },
        new RegExp(`^Only the mode "identity" uses ${name}$`),
      ]),
      ["an oscillator without its mode", { massKg: 1, velocityMs: 0 }, /"oscillator" uses massKg, velocityMs$/],
      ["blank lhs", { ...identity, lhs: " " }, /lhs is required/],
      ["lhs", { ...identity, lhs: ["x"] }, /lhs must be a string/],
      ["rhs", { ...identity, rhs: null }, /rhs must be a string/],
      ["symbols", { ...identity, symbols: "x" }, /symbols must be a list of strings/],
      ["a symbol", { ...identity, symbols: [5] }, /symbol must be a string/],
      ["assumptions", { ...identity, assumptions: "real" }, /assumptions must be an object/],
      ["an assumption", { ...identity, assumptions: { x: "even" } }, /An assumption must be one of: real, positive/],
      ["a misspelled mass", { ...oscillator, massKG: 2 }, /^Unknown field: massKG$/],
      ["no mass", { ...oscillator, massKg: 0 }, /^massKg must be above 0$/],
      ["a negative stiffness", { ...oscillator, stiffnessNm: -9 }, /^stiffnessNm must be above 0$/],
      ["a misspelled side", { lhs: "x", rsh: "x" }, /^Unknown field: rsh$/],
      ["two unknown fields", { ...identity, a: 1, b: 2 }, /^Unknown field: a, b$/],
    ];
  },
  "science.units.check": () => {
    const convert = { mode: "convert", value: 5, fromUnit: "m", toUnit: "km" };
    const required = /value, fromUnit and toUnit are required/;
    return [
      ...NO_OBJECT,
      ["mode", { ...convert, mode: "Convert" }, /mode must be oscillator or convert/],
      ["value", { ...convert, value: null }, /value must be a number/],
      ["no value", { ...convert, value: undefined }, required],
      ["no fromUnit", { ...convert, fromUnit: undefined }, required],
      ["no toUnit", { ...convert, toUnit: undefined }, required],
      ["no mode", { ...convert, mode: undefined }, /^Only the mode "convert" uses value, fromUnit, toUnit$/],
      ["null as the mode", { value: 0, mode: null }, /^Only the mode "convert" uses value$/],
      ...["value", "fromUnit", "toUnit"].map((name): InvalidRow => [
        `${name} with the oscillator`,
        { mode: "oscillator", massKg: 1, [name]: convert[name as "value"] },
        new RegExp(`^Only the mode "convert" uses ${name}$`),
      ]),
      ...Object.entries({
        massKg: 1,
        stiffnessNm: 4,
        massUnit: "gram",
        stiffnessUnit: "newton / meter",
        expectedUnit: "second",
        trajectoryUnit: "meter",
        expectedLengthUnit: "",
      }).map(([name, value]): InvalidRow => [
        `${name} with a conversion`,
        { ...convert, [name]: value },
        new RegExp(`^Only the mode "oscillator" uses ${name}$`),
      ]),
      ["massKg", { massKg: "heavy" }, /massKg must be a number/],
      ["stiffnessNm", { stiffnessNm: null }, /stiffnessNm must be a number/],
      ["a misspelled mass", { massKG: 2 }, /^Unknown field: massKG$/],
      ["no mass", { massKg: 0 }, /^massKg must be above 0$/],
      ["a negative stiffness", { stiffnessNm: -9 }, /^stiffnessNm must be above 0$/],
      [
        "what older windows sent",
        { massKg: 1, stiffnessNm: 9, seedUnitError: false },
        /^Unknown field: seedUnitError$/,
      ],
      ...[
        "fromUnit",
        "toUnit",
        "massUnit",
        "stiffnessUnit",
        "expectedUnit",
        "trajectoryUnit",
        "expectedLengthUnit",
      ].map((name): InvalidRow => [name, { [name]: 5 }, new RegExp(`^${name} must be a string$`)]),
    ];
  },
  "science.oscillator.editStiffness": ({ projectId, target }) => {
    const valid = { projectId, requestId: "edit", expectedTarget: target, stiffnessNm: 9 };
    const message = /Positive stiffness, target digest and request ID required/;
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { ...valid, projectId: undefined }, /projectId is required/],
      ["no request ID", { ...valid, requestId: undefined }, message],
      ["empty request ID", { ...valid, requestId: "" }, message],
      ["request ID", { ...valid, requestId: 5 }, message],
      ["expectedTarget", { ...valid, expectedTarget: "abc" }, message],
      ["stiffness as text", { ...valid, stiffnessNm: "9" }, message],
      ["no stiffness", { ...valid, stiffnessNm: undefined }, message],
      ["zero", { ...valid, stiffnessNm: 0 }, message],
      ["an unknown field", { ...valid, massKg: 2 }, /^Unknown field: massKg$/],
    ];
  },
  "science.oscillator.run": ({ projectId }) => {
    const valid = { projectId, attemptId: "N1", stiffnessNm: 9 };
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { ...valid, projectId: undefined }, /projectId is required/],
      ["no attempt", { ...valid, attemptId: undefined }, /attemptId is required/],
      ["blank attempt", { ...valid, attemptId: " " }, /attemptId is required/],
      ["attempt", { ...valid, attemptId: ["N1"] }, /attemptId is required/],
      ["bindingId", { ...valid, bindingId: ["x"] }, /bindingId must be a string/],
      ...["massKg", "stiffnessNm", "displacementM", "velocityMs", "toleranceM"].flatMap(name =>
        [null, "2 kg", " ", "NaN", "-Infinity", false, [2], {}].map((value): InvalidRow => [
          `${name} ${JSON.stringify(value)}`,
          { ...valid, [name]: value },
          new RegExp(`^${name} must be a number$`),
        ]),
      ),
      ["seedUnitError", { ...valid, seedUnitError: "false" }, /seedUnitError must be a boolean/],
      ["updateTarget", { ...valid, updateTarget: "false" }, /updateTarget must be a boolean/],
      ["a misspelled mass", { ...valid, massKG: 2 }, /^Unknown field: massKG$/],
      ["a misspelled attempt", { projectId, attemptID: "N1" }, /^Unknown field: attemptID$/],
      ...["massKg", "stiffnessNm", "toleranceM"].map((name): InvalidRow => [
        `${name} 0`,
        { ...valid, [name]: 0 },
        new RegExp(`^${name} must be above 0$`),
      ]),
    ];
  },
  "science.verify.record": ({ projectId, target }) => {
    const check = {
      checkId: "c1",
      targetAttempt: "R0",
      name: "reference",
      engine: "custom",
      criterion: "absolute error",
      observed: 0,
      passed: true,
      sourceDigest: target,
      envDigest: target,
    };
    const message = /Invalid VerificationCheck payload/;
    return [
      ["params are a string", "x", /params must be an object/, { projectId }],
      ["no project", { check }, /projectId is required/],
      ["request ID", { projectId, check, requestId: 5 }, message],
      ["no check", { projectId }, message],
      ["a check that is a text", { projectId, check: "x" }, message],
      ["no checkId", { projectId, check: { ...check, checkId: undefined } }, message],
      ["passed", { projectId, check: { ...check, passed: "true" } }, message],
      ["observed", { projectId, check: { ...check, observed: null } }, message],
      ["an unknown field", { projectId, check, later: 1 }, /^Unknown field: later$/],
    ];
  },
  "science.metrology.propagate": () => {
    const input = { name: "R", value: 100, uncertainty: 1 };
    const valid = { formula: "R", inputs: [input] };
    const of = (more: object) => ({ ...valid, inputs: [{ ...input, ...more }] });
    const samples = /monteCarloSamples must be between 500 and 200000/;
    return [
      ...NO_OBJECT,
      ["formula", { ...valid, formula: " " }, /formula is required/],
      ["no inputs", { formula: "R" }, /inputs must be a list/],
      ["empty inputs", { ...valid, inputs: [] }, /inputs must have at least one entry/],
      ["an input", { ...valid, inputs: ["R"] }, /Each input must be an object/],
      ["name", of({ name: 5 }), /name of an input is required/],
      ["value", of({ value: null }), /value of an input must be a number/],
      ["uncertainty", of({ uncertainty: undefined }), /uncertainty of an input must be a number/],
      ["unit", of({ unit: 5 }), /unit of an input must be a string/],
      ["type", of({ type: "C" }), /type of an input must be one of: A, B/],
      ["dof", of({ dof: "many" }), /dof of an input must be a number/],
      ["distribution", of({ distribution: "gauss" }), /distribution of an input must be one of: normal, uniform/],
      ["student_t without dof", of({ distribution: "student_t" }), /student_t needs a dof above 2/],
      ["student_t with a small dof", of({ distribution: "Student_T", dof: 2 }), /student_t needs a dof above 2/],
      ["correlations", { ...valid, correlations: {} }, /correlations must be a list/],
      ["a correlation", { ...valid, correlations: [{ left: "R", right: "S", r: null }] }, /r of a correlation must be/],
      ["correlationMatrix", { ...valid, correlationMatrix: [1] }, /correlationMatrix must be a list of lists/],
      ["its entry", { ...valid, correlationMatrix: [[null]] }, /An entry of correlationMatrix must be a number/],
      ["outputUnit", { ...valid, outputUnit: 5 }, /outputUnit must be a string/],
      ["coverageProbability", { ...valid, coverageProbability: null }, /coverageProbability must be a number/],
      ["few samples", { ...valid, monteCarloSamples: 499 }, samples],
      ["many samples", { ...valid, monteCarloSamples: 200_001 }, samples],
      ["half a sample", { ...valid, monteCarloSamples: 500.5 }, /monteCarloSamples must be a whole number/],
      ["seed", { ...valid, seed: 7.5 }, /seed must be a whole number/],
      ["an unknown field", { ...valid, samples: 500 }, /^Unknown field: samples$/],
      ["an unknown field of an input", of({ uncertanty: 1 }), /^Unknown field: inputs\.0\.uncertanty$/],
      [
        "an unknown field of a correlation",
        { ...valid, correlations: [{ left: "R", right: "S", r: 0, rho: 1 }] },
        /^Unknown field: correlations\.0\.rho$/,
      ],
      ["a correlation that is no object", { ...valid, correlations: [5] }, /Each correlation must be an object/],
    ];
  },
  "science.metrology.fit": () => {
    const valid = { x: [1, 2, 3], y: [2, 4, 6] };
    return [
      ...NO_OBJECT,
      ["no x", { y: valid.y }, /x must be a list of numbers/],
      ["an entry of x", { ...valid, x: [1, null, 3] }, /An entry of x must be a number/],
      ["an entry of y", { ...valid, y: [2, "four", 6] }, /An entry of y must be a number/],
      ["sigmaY", { ...valid, sigmaY: 1 }, /sigmaY must be a list of numbers/],
      ["an entry of sigmaY", { ...valid, sigmaY: [1, null, 1] }, /An entry of sigmaY must be a number/],
      ["model", { ...valid, model: "cubic" }, /model must be one of: linear, quadratic/],
      ["null model", { ...valid, model: null }, /model must be one of/],
      ["a label, which the worker never read", { ...valid, xLabel: "I" }, /^Unknown field: xLabel$/],
    ];
  },
  "science.metrology.auditUnits": () => [
    ...NO_OBJECT,
    ["no source", {}, /source must be a string/],
    ["source", { source: ["x"] }, /source must be a string/],
    ["an unknown field", { source: "", later: 1 }, /^Unknown field: later$/],
  ],
  "project.rerunVerify": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["no project", { attemptId: "R0" }, /projectId is required/],
    ["no attempt", { projectId }, /attemptId is required/],
    ["attempt", { projectId, attemptId: ["R0"] }, /attemptId is required/],
    ["requestId", { projectId, attemptId: "R0", requestId: 5 }, /requestId must be a string/],
  ],
  "dataset.list": ({ projectId }) => [["params are a string", "x", /params must be an object/, { projectId }]],
  "dataset.history": ({ projectId }) => [
    ["no project", { datasetId: "d" }, /projectId is required/],
    ["no dataset", { projectId }, /datasetId must be a string/],
    ["dataset", { projectId, datasetId: ["d"] }, /datasetId must be a string/],
  ],
  "dataset.get": ofTable,
  "table.describe": ofTable,
  "dataset.verify": ofTable,
  "dataset.relink": context => [
    ...ofTable(context),
    ["no file", { projectId: context.projectId, source: SOURCE }, /file is required/],
    ["file", { projectId: context.projectId, source: SOURCE, file: ["x"] }, /file is required/],
  ],
  "dataset.import.begin": ({ projectId }) => [
    ["no project", {}, /projectId is required/],
    ["file", { projectId, file: ["x"] }, /file must be a string/],
  ],
  "dataset.import.append": ({ projectId }) => {
    const valid = { projectId, token: "x", offset: 0, data: "" };
    return [
      ["no project", { ...valid, projectId: undefined }, /projectId is required/],
      ["no token", { ...valid, token: undefined }, /token must be a string/],
      ["offset", { ...valid, offset: "0" }, /offset must be a number/],
      ["data", { ...valid, data: [50] }, /data must be a string/],
    ];
  },
  "dataset.import.preview": ({ projectId }) => [
    ["no token", { projectId, options: { format: "csv" } }, /token must be a string/],
    ...invalidOptions({ projectId, token: "x" }),
  ],
  "dataset.import.commit": ({ projectId }) => {
    const column = { id: "x", label: "x", type: "number", nullable: false };
    const valid = { projectId, token: "x", options: { format: "csv" }, columns: [column] };
    const columns = (value: unknown) => ({ ...valid, columns: value });
    return [
      ["no project", { ...valid, projectId: undefined }, /projectId is required/],
      ["no token", { ...valid, token: undefined }, /token must be a string/],
      ...invalidOptions(valid),
      ["no columns", columns(undefined), /^columns: /],
      ["empty columns", columns([]), /^columns: /],
      ["the same column twice", columns([column, column]), /^columns: /],
      ["type of a column", columns([{ ...column, type: "float" }]), /^columns\.0\.type: /],
      ["nullable of a column", columns([{ ...column, nullable: "no" }]), /^columns\.0\.nullable: /],
      ["an unknown field of a column", columns([{ ...column, units: "m" }]), /^columns\.0: .*units/],
      ["packaged", { ...valid, packaged: "false" }, /packaged must be a boolean/],
      ["datasetId", { ...valid, datasetId: 5 }, /datasetId must be a string/],
      ["expectedRevision", { ...valid, expectedRevision: "1" }, /expectedRevision must be a number/],
      ...["label", "origin", "author", "method", "license"].map((name): InvalidRow => [
        name,
        { ...valid, [name]: 5 },
        new RegExp(`^${name} must be a string$`),
      ]),
      ["requestId", { ...valid, requestId: 5 }, /requestId must be a string/],
      ["an unknown field", { ...valid, licence: "MIT" }, /^Unknown field: licence$/],
    ];
  },
  "dataset.import.cancel": ({ projectId }) => [
    ["no project", { token: "x" }, /projectId is required/],
    ["no token", { projectId }, /token must be a string/],
  ],
  "table.query": ({ projectId }) => [
    ...invalidView({ projectId, source: SOURCE }),
    ["rowId", { projectId, source: SOURCE, rowId: "last" }, /rowId must be a number/],
    ["columns", { projectId, source: SOURCE, columns: "x" }, /columns must be a list of strings/],
  ],
  "table.statistics": ({ projectId }) => [
    ...invalidView({ projectId, source: SOURCE }),
    ["columns", { projectId, source: SOURCE, columns: [1] }, /An entry of columns must be a string/],
    ["a range, which only a plot has", { projectId, source: SOURCE, xRange: [1, 2] }, /^Unknown field: xRange$/],
  ],
  "plot.query": ({ projectId }) => invalidPlot({ projectId, source: SOURCE, x: "x", y: "y" }),
  "plot.nearest": ({ projectId }) => {
    const valid = { projectId, source: SOURCE, x: "x", y: "y", at: 1 };
    return [
      ...invalidPlot(valid),
      ["no at", { ...valid, at: undefined }, /at must be a number/],
      ["null at", { ...valid, at: null }, /at must be a number/],
      ["pickY", { ...valid, pickY: 5 }, /pickY must be a string/],
      ...["nearY", "spanX", "spanY"].map((name): InvalidRow => [
        name,
        { ...valid, [name]: "far" },
        new RegExp(`^${name} must be a number$`),
      ]),
    ];
  },
  "plot.convertAxes": () => {
    const pair = { xAxis: { unit: "s" }, yAxis: { unit: "m" } };
    return [
      ...NO_OBJECT,
      ["no left side", { right: pair }, /left must be an object/],
      ["right side", { left: pair, right: "m" }, /right must be an object/],
      ["no y axis", { left: pair, right: { xAxis: pair.xAxis } }, /right\.yAxis must be an object/],
      ["no unit", { left: { ...pair, xAxis: {} }, right: pair }, /unit of left\.xAxis is required/],
      ["unit", { left: { ...pair, xAxis: { unit: ["s"] } }, right: pair }, /unit of left\.xAxis is required/],
    ];
  },
  "calibration.preview": ({ projectId }) => invalidFit({ projectId, source: SOURCE, x: "x", y: "y", model: "linear" }),
  "science.calibration.run": ({ projectId }) => {
    const valid = { projectId, source: SOURCE, x: "x", y: "y", model: "linear" };
    return [
      ...invalidFit(valid),
      ["requestId", { ...valid, requestId: 5 }, /requestId must be a string/],
      ["attemptId", { ...valid, attemptId: 5 }, /attemptId must be a string/],
      ["block", { ...valid, block: "false" }, /block must be a boolean/],
      ["rerun", { ...valid, rerun: ["R0"] }, /rerun must be a string/],
    ];
  },
  "data.export": ({ projectId, fresh }) => {
    const valid = { projectId, source: SOURCE, dest: fresh };
    return [
      ...invalidView(valid),
      ["no dest", { ...valid, dest: undefined }, /Local output required/],
      ["dest", { ...valid, dest: 5 }, /Local output required/],
      ["columns", { ...valid, columns: "x" }, /columns must be a list of strings/],
      ["separator", { ...valid, separator: null }, /separator must be a string/],
      ["one end of xRange", { ...valid, xRange: [1] }, /xRange must be two numbers/],
      ["rowRange", { ...valid, rowRange: 5 }, /rowRange must be two numbers/],
      ["an end of rowRange", { ...valid, rowRange: [0, "1"] }, /An end of rowRange must be a number/],
      ["rawBytes", { ...valid, rawBytes: "true" }, /rawBytes must be a boolean/],
    ];
  },
  "data.operation.get": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
    ["id", { projectId, id: 0 }, /id must be a string/],
    ["token", { projectId, token: ["x"] }, /token must be a string/],
  ],
  "data.operation.cancel": invalidCancel,
  "graph.compare.v2": invalidComparison,
  "comparison.prepare": invalidComparison,
  "comparison.resolve": invalidComparison,
  "comparison.cancel": invalidCancel,
  "comparison.page": ({ projectId }) => [
    ["no project", { token: "x" }, /projectId is required/],
    ["no token", { projectId }, /token must be a string/],
    ["offset", { projectId, token: "x", offset: "1" }, /Invalid page/],
    ["half a row", { projectId, token: "x", offset: 0.5 }, /Invalid page/],
    ["below 0", { projectId, token: "x", offset: -1 }, /Invalid page/],
  ],
  "comparison.export": ({ projectId, fresh }) => [
    ["no project", { token: "x", dest: fresh }, /projectId is required/],
    ["no token", { projectId, dest: fresh }, /token must be a string/],
    ["no dest", { projectId, token: "x" }, /Local output required/],
    ["empty dest", { projectId, token: "x", dest: "" }, /Local output required/],
    ["safe", { projectId, token: "x", dest: fresh, safe: "false" }, /safe must be a boolean/],
  ],
  "comparison.release": ({ projectId }) => [
    ["no project", { token: "x" }, /projectId is required/],
    ["no token", { projectId }, /token must be a string/],
    ["token", { projectId, token: ["x"] }, /token must be a string/],
  ],
  "comparison.snapshot.create": context => {
    const { projectId } = context;
    const valid = { projectId, refs: [side(projectId, 1), side(projectId, 2)] };
    const second = (more: object) => ({ ...valid, refs: [valid.refs[0], { ...valid.refs[1], ...more }] });
    const inFull = /Each of refs must name an artifact or a dataset revision in full/;
    return [
      ...invalidComparison(context).filter(([label]) => label !== "operationKey"),
      ["a ref without a kind", second({ kind: undefined }), inFull],
      ["a short digest", second({ digest: "x" }), /Expected 64-char hex SHA-256 digest/],
      ["no revision", second({ revision: undefined }), inFull],
      ["no schema digest", second({ schemaDigest: undefined }), inFull],
      ["null confirmed", { ...valid, confirmed: null }, /confirmed must be a boolean/],
      ["requestId", { ...valid, requestId: 5 }, /requestId must be a string/],
      ["an unknown field", { ...valid, operationKey: "x" }, /^Unknown field: operationKey$/],
    ];
  },
  "comparison.snapshot.list": ({ projectId }) => [
    ["params are a string", "x", /params must be an object/, { projectId }],
  ],
  "comparison.snapshot.get": ofSnapshot,
  "comparison.snapshot.verify": ofSnapshot,
  "comparison.snapshot.sources": ofSnapshot,
  "library.search": invalidSearch,
  "citation.list": invalidSearch,
  "citation.get": ofCitation,
  "citation.history": ofCitation,
  "citation.create": invalidCitation,
  "citation.import.apply": invalidCitation,
  "citation.update": invalidCitation,
  "citation.confirmReading": ({ projectId }) => {
    const valid = { projectId, requestId: "r", citationId: "s", expectedRevision: 1, locator: "p. 1" };
    return [
      ...wrongChange(valid),
      ...wrongName(valid, "citationId"),
      ...wrongRevision(valid),
      ...wrong(valid, "locator", /^locator is required$/, undefined, null, 5, " "),
    ];
  },
  "citation.exportBibTeX": ({ projectId }) => wrong({ projectId }, "search", /^Unknown field: search$/, "x"),
  "citation.import.preview": ({ projectId }) => [
    ...wrong({ projectId }, "text", /^text must be a string$/, undefined, ["@misc{x}"]),
    ...wrong({ projectId }, "text", /^text must have at most 4 000 000 characters$/, " ".repeat(4_000_001)),
    ...wrong({ projectId, text: "" }, "file", /^Unknown field: file$/, "x.bib"),
  ],
  "citation.verify": ({ projectId }) => {
    const valid = { projectId, citationId: "s", expectedRevision: 1, provider: "arXiv" };
    return [
      ...wrongName(valid, "citationId"),
      ...wrongRevision(valid, "expectedRevision", 1),
      ...wrong(valid, "provider", /^provider must be Crossref, DataCite or arXiv$/, undefined, null, "crossref"),
      ...wrong(valid, "doi", /^Unknown field: doi$/, "10.1/x"),
    ];
  },
  "library.attachment.import": ({ projectId, root }) => {
    const valid = { projectId, requestId: "r", citationId: "s", expectedRevision: 1, file: path.join(root, "a.py") };
    return [
      ...wrongChange(valid),
      ...wrongName(valid, "citationId"),
      ...wrongRevision(valid, "expectedRevision", 1),
      ...wrong(valid, "file", /^file is required$/, undefined, null, 5, "", [valid.file]),
    ];
  },
  "library.attachment.list": ({ projectId }) =>
    wrong({ projectId }, "citationId", /^citationId must be a string$/, undefined, 5),
  "library.attachment.materials": ({ projectId }) => [
    ...wrong({ projectId }, "citationId", /^citationId must be a string$/, undefined, 5),
    ...wrong({ projectId, citationId: "s" }, "start", /^start must be a whole number$/, "0", 0.5, -1),
  ],
  "library.attachment.open": context => [
    ...invalidAttachment(context),
    ...wrong(
      { projectId: context.projectId, attachmentId: "a", pdfDigest: "d" },
      "offset",
      /^offset must be a whole number$/,
      "0",
      0.5,
      -1,
    ),
  ],
  "library.attachment.verify": invalidAttachment,
  "zotero.status": () => [["params are a string", "x", /params must be an object/]],
  "zotero.connect": () => [
    ...wrong({}, "key", /^key is required$/, undefined, null, 5, ["a".repeat(16)]),
    ...wrong(
      {},
      "key",
      /^A Zotero key has 16 to 128 letters and digits$/,
      "",
      "a".repeat(15),
      "a".repeat(129),
      "a-".repeat(9),
    ),
  ],
  "zotero.search": invalidZoteroPage,
  "zotero.collections": invalidZoteroPage,
  "zotero.changes": context => {
    const { valid, rows } = ofZotero(context);
    return [
      ...rows,
      ...wrong(valid, "start", /^start must be a whole number$/, null, "0", 0.5, -1),
      ...wrong(valid, "rescan", /^rescan must be a boolean$/, null, "true"),
    ];
  },
  "zotero.material.list": context => {
    const { valid, rows } = ofZotero(context, { kind: "note", parent: KEY });
    return [
      ...rows,
      ...wrong(valid, "kind", /^kind must be note or annotation$/, undefined, null, "tag"),
      ...wrongKey(valid, "parent", undefined),
      ...wrong(valid, "start", /^start must be a whole number$/, "0", 0.5, -1),
      ...wrong(valid, "start", /^start must be at most 1 000 000$/, 1_000_001),
    ];
  },
  "zotero.pdf.list": context => {
    const { valid, rows } = ofZotero(context, { parent: KEY });
    return [...rows, ...wrongKey(valid, "parent", undefined)];
  },
  "zotero.pdf.import": context => {
    const file = { parent: KEY, key: KEY, server: "S", version: 1, citationId: "s", expectedRevision: 1 };
    const { valid, rows } = ofZotero(context, file);
    return [
      ...rows,
      ...wrongChange({ ...valid, requestId: "r" }),
      ...wrongKey(valid, "parent", undefined),
      ...wrongKey(valid, "key", undefined),
      ...wrong(valid, "server", /^server must be a string$/, undefined, null, 5),
      ...wrongRevision(valid, "version"),
      ...wrongName(valid, "citationId"),
      ...wrongRevision(valid, "expectedRevision", 1),
    ];
  },
  "zotero.sync.preview": context => {
    const source = ofZotero(context, { citationId: "s", direction: "send" });
    const note = ofZotero(context, { kind: "note", parent: KEY, citationId: "s", direction: "send", text: "x" });
    const collection = ofZotero(context, { kind: "collection", direction: "send", name: "C" });
    const direction = /^direction must be import or send$/;
    return [
      ...source.rows,
      ...note.rows,
      ...collection.rows,
      ...wrong(source.valid, "projectId", /^projectId is required$/, undefined),
      ...wrongKey(source.valid, "key"),
      ...wrongKey(source.valid, "collection"),
      ...wrongName(source.valid, "citationId"),
      ...wrong(source.valid, "direction", direction, undefined, "both"),
      ...wrong(source.valid, "text", /^Unknown field: text$/, "x"),
      ...wrong(note.valid, "kind", /^kind must be note, annotation or collection$/, undefined, null, "tag"),
      ...wrongKey(note.valid, "parent", undefined),
      ...wrongKey(note.valid, "key"),
      ...wrong(note.valid, "direction", direction, undefined, "both"),
      ...wrong(note.valid, "text", /^text must be a string$/, null, 5),
      ...wrong(note.valid, "expectedVersion", /^expectedVersion must be a number$/, null, "1"),
      ...wrong(note.valid, "server", /^server must be a string$/, null, 5),
      ...wrong(note.valid, "collection", /^Unknown field: collection$/, KEY),
      ...wrongKey(collection.valid, "key"),
      ...wrong(collection.valid, "direction", /direction must be send$/, undefined, "import"),
      ...wrong(collection.valid, "name", /^name must be a string$/, undefined, 5),
      ...wrong(collection.valid, "name", /^name is required$/, "", " "),
      ...wrong(collection.valid, "citationId", /^Unknown field: citationId$/, "s"),
    ];
  },
  "zotero.sync.apply": context => [
    ...invalidPlan(context),
    ...wrong(
      { projectId: context.projectId, planId: "00000000-0000-4000-8000-000000000000" },
      "resolveConflicts",
      /^resolveConflicts must be a boolean$/,
      "true",
      1,
    ),
  ],
  "zotero.sync.cancel": invalidPlan,
  "zotero.sync.receipt": invalidPlan,
  "publication.list": () => [["no project", {}, /projectId is required/]],
  "publication.get": ({ projectId }) =>
    wrong({ projectId }, "publicationId", /^publicationId must be a string$/, undefined, null, 5),
  "graph.deadEnd.record": invalidBranch,
  "graph.branch.create": invalidBranch,
  "graph.epistemic.list": ({ projectId }) => [
    ...wrongFilters({ projectId }),
    ...wrong({ projectId }, "freshness", /^freshness must be a string$/, true),
  ],
  "graph.epistemic.get": invalidNode,
  "graph.epistemic.history": invalidNode,
  "graph.epistemic.record": ({ projectId }) => {
    const valid = { projectId, requestId: "r", nodeId: "n", kind: "claim", label: "C" };
    const edge = { targetId: "ep:h:1", kind: "supports" };
    return [
      ...wrongChange(valid),
      ...wrongName(valid, "nodeId"),
      ...wrong(valid, "kind", /^kind must be a kind of node$/, undefined, null, "idea"),
      ...wrong(valid, "label", /^label is required$/, undefined, 5, " "),
      ...wrong(valid, "label", /^label must have at most 512 characters$/, "x".repeat(513)),
      ...wrong(valid, "expectedRevision", /^expectedRevision must be a whole number$/, "0", 0.5, -1),
      ...wrong(valid, "data", /^data must be an object$/, "ab", ["ab"], 5),
      ...wrong(valid, "edges", /^edges must be a list$/, edge, "x"),
      ...wrong(valid, "edges", /^Each edge must be an object$/, ["ep:h:1"], [null]),
      ...wrong(valid, "edges", /^targetId of an edge must be a string$/, [{ ...edge, targetId: 5 }]),
      ...wrong(valid, "edges", /^kind of an edge must be /, [{ ...edge, kind: "verifies" }], [{ targetId: "x" }]),
      ...wrong(valid, "edges", /^Unknown field: edges\.0\.why$/, [{ ...edge, why: "" }]),
      ...wrong(valid, "edge", /^Unknown field: edge$/, [edge]),
    ];
  },
  "manuscript.document.list": () => [["no project", {}, /projectId is required/]],
  "manuscript.document.get": ofDocument,
  "manuscript.validate": ofDocument,
  "manuscript.impact": ofDocument,
  "manuscript.binding.list": ofDocument,
  "manuscript.document.create": ({ projectId }) => {
    const valid = { projectId, requestId: "r", manuscriptId: "m", expectedRevision: 0, document: DOCUMENT };
    return [
      ...wrongChange(valid),
      ...wrongName(valid, "manuscriptId"),
      ...wrongRevision(valid),
      ...wrongDocument(valid),
    ];
  },
  "manuscript.document.update": invalidUpdate,
  "manuscript.document.archive": onlyRevision,
  "manuscript.document.restore": onlyRevision,
  "manuscript.document.duplicate": context => {
    const { valid, rows } = ofRevision(context, { newId: "n", title: "T" });
    return [
      ...rows,
      ...wrongName(valid, "newId"),
      ...wrong(valid, "title", /^title is required$/, undefined, null, 5, " "),
      ...wrong(valid, "title", /^title must have at most 300 characters$/, "x".repeat(301)),
    ];
  },
  "manuscript.revision.list": ofDocument,
  "manuscript.revision.get": ({ projectId }) => {
    const valid = { projectId, manuscriptId: "m", revision: 1 };
    return [...wrongDocumentId(valid), ...wrongRevision(valid, "revision", 1)];
  },
  "manuscript.revision.diff": ({ projectId }) => {
    const valid = { projectId, manuscriptId: "m", a: 1, b: 1 };
    return [...wrongDocumentId(valid), ...wrongRevision(valid, "a", 1), ...wrongRevision(valid, "b", 1)];
  },
  "manuscript.revision.save": context => [
    ...invalidUpdate(context),
    ...wrong(
      ofRevision(context, { document: DOCUMENT }).valid,
      "expectedDraft",
      /^expectedDraft must be a string or null$/,
      0,
      false,
    ),
  ],
  "manuscript.revision.restore": context => {
    const { valid, rows } = ofRevision(context, { revision: 1 });
    return [...rows, ...wrongRevision(valid, "revision", 1)];
  },
  "manuscript.draft.get": ofDocument,
  "manuscript.draft.save": context => {
    const { valid, rows } = ofRevision(context, { text: "x" });
    return [
      ...rows,
      ...wrong(valid, "text", /^text must be a string$/, undefined, null, 5),
      ...wrong(valid, "text", /^text must have at most 2 000 000 characters$/, "x".repeat(2_000_001)),
      ...wrong(valid, "previous", /^previous must be a string$/, null, 5),
    ];
  },
  "manuscript.draft.discard": context => {
    const { valid, rows } = ofRevision(context);
    return [...rows, ...wrong(valid, "previous", /^previous must be a string$/, null, 5)];
  },
  "manuscript.rebind": context => {
    const { valid, rows } = ofRevision(context, { binding: BINDING });
    return [...rows, ...wrongBinding(valid), ...wrong(valid, "at", /^Unknown field: at$/, 0)];
  },
  "manuscript.binding.remove": context => {
    const { valid, rows } = ofRevision(context, { key: "T" });
    return [...rows, ...wrongName(valid, "key"), ...wrong(valid, "keys", /^Unknown field: keys$/, ["T"])];
  },
  "manuscript.applyChangeSet": context => {
    const { valid, rows } = ofRevision(context, { key: "T" });
    return [...rows, ...invalidKeys(valid)];
  },
  "manuscript.citation.refresh": context => {
    const { valid, rows } = ofRevision(context, { at: 0 });
    return [...rows, ...wrongRevision(valid, "at")];
  },
  "manuscript.classify": context => {
    const { valid, rows } = ofRevision(context, { at: 0, role: "constant" });
    return [
      ...rows,
      ...wrongRevision(valid, "at"),
      ...wrong(valid, "role", /^role must be constant, example, structural or citation$/, undefined, null, "guess"),
      ...wrong(valid, "citationAt", /^citationAt must be a whole number$/, "0", 0.5),
    ];
  },
  "manuscript.export.source": ({ projectId }) => {
    const valid = {
      projectId,
      manuscriptId: "m",
      expectedRevision: 1,
      baseDigest: "0".repeat(64),
      mode: "final",
      format: "md",
    };
    return [
      ...wrongDocumentId(valid),
      ...wrongRevision(valid),
      ...wrong(valid, "baseDigest", /^baseDigest must be a string$/, undefined),
      ...wrong(valid, "mode", /^mode must be draft or final$/, undefined, null, "last"),
      ...wrong(valid, "format", /^format must be tex, md or bib$/, undefined, null, "latex"),
      ...wrong(valid, "dest", /^Unknown field: dest$/, "x"),
    ];
  },
  "manuscript.list": ({ projectId }) => wrong({ projectId }, "manuscriptId", /^Unknown field: manuscriptId$/, "m"),
  "manuscript.get": invalidFragment,
  "manuscript.history": invalidFragment,
  "manuscript.bind": context => {
    const result = { attemptId: "a", artifactId: "T" };
    const { document, fragment, rows } = ofBoth(context, { binding: BINDING }, result);
    return [
      ...rows,
      ...wrongBinding(document),
      ...wrong(document, "at", /^at must be a whole number$/, "0", 0.5, -1),
      ...wrong(document, "template", /^Unknown field: template$/, "{{result}}"),
      ...wrong(fragment, "attemptId", /^attemptId must be a string$/, undefined, null, 5),
      ...wrong(fragment, "artifactId", /^artifactId must be a string$/, undefined, null, 5),
      ...wrongFragmentText(fragment),
      ...wrong(fragment, "historical", /^historical must be a boolean$/, "true", 1),
      ...wrong(fragment, "binding", /^Unknown field: binding$/, BINDING),
    ];
  },
  "manuscript.proposeUpdate": context => {
    const { document, fragment, rows } = ofBoth(context, { key: "T" }, {});
    return [
      ...rows,
      ...invalidKeys(document),
      ...wrongFragmentText(fragment),
      ...wrong(fragment, "artifactId", /^artifactId must be a string$/, 5),
      ...wrong(fragment, "keys", /^Unknown field: keys$/, ["T"]),
    ];
  },
  "manuscript.acceptUpdate": invalidDecision,
  "manuscript.keepPrevious": invalidDecision,
  "manuscript.markHistorical": context => {
    const { document, fragment, rows } = ofBoth(context, { key: "T", reason: "Old" }, {});
    return [
      ...rows,
      ...invalidKeys(document),
      ...wrong(document, "reason", /^reason is required$/, undefined, null, 5, " "),
      ...wrongFragmentText(fragment),
      ...wrong(fragment, "reason", /^Unknown field: reason$/, "Old"),
    ];
  },
  "manuscript.export": context => {
    const { projectId, fresh } = context;
    const { valid, ofBoth: rows } = ofRevision(context, { dest: fresh });
    const fragments = { projectId, dest: fresh };
    return [
      ...rows,
      ...wrongName(valid, "manuscriptId").slice(1),
      ...wrong(valid, "dest", /^Local output required$/, undefined, null, 5, "", " "),
      ...wrong(valid, "mode", /^mode must be draft or final$/, null, "--draft"),
      ...wrong(valid, "includePdf", /^includePdf must be a boolean$/, null, "true", 1),
      ...wrong(valid, "format", /^Unknown field: format$/, "latex"),
      ...wrongFragmentsExport(fragments),
      ...wrong(fragments, "dest", /^Local output required$/, undefined, null, 5, ""),
      ...wrong(fragments, "includePdf", /^Unknown field: includePdf$/, true, false),
    ];
  },
  "manuscript.export.preview": ({ projectId }) => [
    ...wrongFragmentsExport({ projectId }),
    ...wrong({ projectId }, "manuscriptId", /^manuscriptId must have /, "a b"),
  ],
  "tex.status": () => [["params are a string", "x", /params must be an object/]],
  "tex.compile": ({ projectId }) => {
    const valid = { projectId, manuscriptId: "m", expectedRevision: 1, baseDigest: "0".repeat(64) };
    return [
      ...wrongDocumentId(valid),
      ...wrongRevision(valid),
      ...wrong(valid, "baseDigest", /^baseDigest must be a string$/, undefined, null),
      ...wrong(valid, "mode", /^mode must be draft or final$/, "last", 5),
      ...wrong(valid, "dest", /^Unknown field: dest$/, "x"),
    ];
  },
  "tex.cancel": ({ projectId }) => [["params are a string", "x", /params must be an object/, { projectId }]],
};

/** Every file and folder below `dir` with its size and time of change. */
function tree(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, encoding: "utf8" })
    .sort()
    .map(name => {
      const { size, mtimeMs } = fs.statSync(path.join(dir, name));
      return `${name} ${size} ${mtimeMs}`;
    });
}

test("invalid params of every method in the map are refused before any side effect", async t => {
  const seed = (project: Project) => {
    seedApprovals(project);
    seedPlans(project);
    seedResults(project);
  };
  const keychain = new InMemoryKeychainBackend();
  const { base, root, projectId, send, journal } = await rpcHost(t, seed, {}, { keychain });
  const { target } = await send("project.inspect", {}, { projectId });
  fs.writeFileSync(path.join(root, "a.py"), "print(1)\n");
  const started: string[] = [];
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
    t.mock.method(childProcess, name, () => {
      started.push(name);
      throw new Error("A refused request must not start a process");
    });
  }
  // The host imports these functions by name: this updates the names too, now and after the mocks are gone.
  syncBuiltinESMExports();

  const context = { root, projectId, target, fresh: path.join(base, "fresh") };
  const files = tree(base);
  const events = journal();
  const projects = await send("host.projects.list", {});
  for (const [method, rows] of Object.entries(INVALID)) {
    for (const [label, params, message, meta] of rows(context)) {
      const name = `${method}: ${label}`;
      await assert.rejects(send(method, params, meta), (err: ServiceError) => {
        assert.equal(err.failure.code, "INVALID_REQUEST", name);
        assert.match(err.message, message, name);
        return true;
      });
      assert.deepEqual(journal(), events, `${name}: no journal entry`);
      assert.deepEqual(started, [], `${name}: no process started`);
      assert.deepEqual(keychain.listRefs(), [], `${name}: no key stored`);
    }
    // Not after each row: reading the folders takes longer than the requests.
    assert.deepEqual(tree(base), files, `${method}: no file written`);
  }
  assert.deepEqual(await send("host.projects.list", {}), projects, "the same projects are open");
  t.mock.restoreAll();
  syncBuiltinESMExports();
});

test("params are not looked at before host.hello", async t => {
  const { base } = await fixture(t);
  const socket = net.createConnection(fs.readFileSync(path.join(base, "host", "endpoint"), "utf8").trim());
  t.after(() => socket.destroy());
  socket.write(JSON.stringify({ kind: "req", id: "1", method: "host.projects.open", params: { root: 5 } }) + "\n");
  const [line] = await once(socket, "data");
  assert.equal(JSON.parse(String(line)).failure.code, "UNAUTHORIZED");
});
