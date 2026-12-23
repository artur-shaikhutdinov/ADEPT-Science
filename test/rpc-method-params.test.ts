// Pins what the host does with the params of the first methods of the RPC method map (R2, #62): what the web client, the
// CLI and older clients send, and odd input. A row is one request and its outcome: "ok" or the failure code.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";
import type { ApprovalHistoryItem, EventRecord, ServiceError } from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

type Meta = { projectId?: unknown; requestId?: unknown };
type Row = [label: string, params: unknown, meta: Meta | undefined, outcome: string];

const APPROVALS = 40;

/** A host with one open project whose journal holds approvals `a0`, `a1`, … without a decision. */
async function fixture(t: { after: (fn: () => unknown) => void }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-rpc-params-"));
  const root = path.join(base, "proj");
  const seed = new Project(root);
  seed.commit({
    requestId: "session",
    type: "SessionStarted",
    data: { sessionId: "s1", profileId: "acp:mock", permissionMode: "supervised" },
  });
  const promptDigest = seed.put(Buffer.from("prompt"));
  seed.commit({ requestId: "turn", type: "TurnStarted", data: { sessionId: "s1", turnId: "t1", promptDigest } });
  for (let i = 0; i < APPROVALS; i++) {
    seed.commit({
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
  seed.close();

  const hostDir = path.join(base, "host");
  const server = new HostServer(hostDir);
  await server.listen();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  t.after(async () => {
    client.close();
    await server.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  // A client can send any JSON: the helper skips the types of HostClient.request on purpose.
  const send = (method: string, params: unknown, meta?: Meta): Promise<RpcResult> =>
    client.request<RpcResult>(method, params as Record<string, unknown>, meta as { projectId?: string });
  const outcome = (method: string, params: unknown, meta?: Meta): Promise<string> =>
    send(method, params, meta).then(
      () => "ok",
      (err: ServiceError) => err.failure.code,
    );
  const check = async (method: string, rows: Row[]) => {
    for (const [label, params, meta, expected] of rows) {
      assert.equal(await outcome(method, params, meta), expected, `${method}: ${label}`);
    }
  };
  const { projectId } = await send("host.projects.open", { root });
  const approval = async (id: string): Promise<ApprovalHistoryItem> => {
    const { approvals } = await send("harness.approval.list", {}, { projectId });
    return approvals.find((a: ApprovalHistoryItem) => a.approvalId === id);
  };
  const journal = (): EventRecord[] => {
    const dir = path.join(root, ".adept", "events");
    return fs
      .readdirSync(dir)
      .sort()
      .flatMap(name => fs.readFileSync(path.join(dir, name), "utf8").trim().split("\n"))
      .map(line => JSON.parse(line));
  };
  return { base, root, projectId: projectId as string, send, outcome, check, approval, journal };
}

test("host.projects.list needs no params and ignores what it does not know", async t => {
  const { check, projectId, send } = await fixture(t);
  await check("host.projects.list", [
    ["no params (web, CLI)", undefined, undefined, "ok"],
    ["null params", null, undefined, "ok"],
    ["empty params", {}, undefined, "ok"],
    ["unknown fields", { projectId: 5, requestId: {}, later: true }, undefined, "ok"],
    ["unrelated meta", {}, { projectId: "nope", requestId: "r" }, "ok"],
    ["params that are not an object", "x", undefined, "ok"],
    ["params that are an array", [], undefined, "ok"],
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
    ["root with a NUL byte", { root: "a\0b" }, undefined, "SERVICE_ERROR"],
    ["root is a file", { root: file }, undefined, "SERVICE_ERROR"],
    ["null mustExist", { root: at("made-null"), mustExist: null }, undefined, "ok"],
    ["mustExist of another type", { root: at("made-string"), mustExist: "true" }, undefined, "ok"],
  ]);
  assert.deepEqual(fs.readdirSync(base).sort(), ["file", "host", "made-null", "made-string", "proj"]);
  await assert.rejects(send("host.projects.open", {}), /^ServiceError: root path is required$|^Error: root path is/);
  await assert.rejects(
    send("host.projects.open", { root, expectedProjectId: 5 }),
    /expectedProjectId must be a string/,
  );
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
    ["threadId of another type", { threadId: 5 }, meta, "ok"],
    ["sessionId of another type", { sessionId: ["s1"] }, meta, "ok"],
    ["params that are not an object", "x", meta, "ok"],
  ]);
  const count = async (params: unknown) => (await send("harness.approval.list", params, meta)).approvals.length;
  assert.equal(await count({ threadId: "thread-a" }), APPROVALS);
  assert.equal(await count({ threadId: "thread-b" }), 0);
  assert.equal(await count({ sessionId: "s1", threadId: "thread-a" }), APPROVALS);
  assert.equal(await count({ sessionId: "other" }), 0);
  // An empty or null filter means no filter.
  for (const empty of ["", null]) assert.equal(await count({ threadId: empty, sessionId: empty }), APPROVALS);
  // A filter of another type is dropped, so the client gets the approvals of every thread.
  assert.equal(await count({ threadId: 5 }), APPROVALS);
});

test("harness.approval.decide: project, approval, decision, reason and request ID", async t => {
  const { projectId, check, approval, journal, send } = await fixture(t);
  const meta = { projectId };
  await check("harness.approval.decide", [
    ["as the web sends it", { approvalId: "a0", decision: "deny" }, meta, "ok"],
    ["all in params", { projectId, approvalId: "a1", decision: "allow-once", reason: "fine" }, undefined, "ok"],
    ["allow-session", { approvalId: "a2", decision: "allow-session" }, meta, "ok"],
    ["revoked", { approvalId: "a3", decision: "revoked" }, meta, "ok"],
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
    ["approval in an array", { approvalId: ["a10"], decision: "deny" }, meta, "ok"],
    ["no decision", { approvalId: "a9" }, meta, "INVALID_REQUEST"],
    ["unknown decision", { approvalId: "a9", decision: "allow" }, meta, "INVALID_REQUEST"],
    ["decision of another type", { approvalId: "a9", decision: ["deny"] }, meta, "INVALID_REQUEST"],
    ["decided before", { approvalId: "a0", decision: "deny" }, meta, "REVIEW_CONFLICT"],
    ["revoked before", { approvalId: "a3", decision: "deny" }, meta, "APPROVAL_REVOKED"],
    ["decided before, wrong decision", { approvalId: "a0", decision: "bad" }, meta, "REVIEW_CONFLICT"],
    ["revoked before, wrong decision", { approvalId: "a3", decision: "bad" }, meta, "APPROVAL_REVOKED"],
    ["request ID used before", { approvalId: "a9", decision: "deny", requestId: "turn" }, meta, "REQUEST_ID_REUSED"],
    ["reason of another type", { approvalId: "a11", decision: "deny", reason: { x: 1 } }, meta, "ok"],
    ["request ID is a number", { approvalId: "a12", decision: "deny", requestId: 5 }, meta, "ok"],
  ]);
  assert.equal((await approval("a9")).decision, undefined, "a refused decision leaves the approval pending");
  assert.equal((await approval("a1")).reason, "fine");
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
  // Written to the journal as they came.
  assert.deepEqual((resolved.get("a11")?.data as { reason: unknown }).reason, { x: 1 });
  assert.equal(resolved.get("a12")?.requestId, 5);

  const result = await send("harness.approval.decide", { approvalId: "a13", decision: "deny" }, meta);
  assert.deepEqual(result, {
    approvalId: "a13",
    sessionId: "s1",
    turnId: "t1",
    decision: "deny",
    seq: journal().length,
  });
});

test("harness.approval.decide with an object as request ID breaks the project", async t => {
  const { root, projectId, check, outcome } = await fixture(t);
  const meta = { projectId };
  // The event reaches the journal, the SQLite index refuses the ID, and the journal cannot be replayed any more.
  await check("harness.approval.decide", [
    ["request ID is an object", { approvalId: "a0", decision: "deny", requestId: { q: 1 } }, meta, "RECOVERY_REQUIRED"],
    ["every later request", { approvalId: "a1", decision: "deny" }, meta, "RECOVERY_REQUIRED"],
  ]);
  assert.equal(await outcome("host.projects.close", {}, meta), "ok");
  assert.equal(await outcome("host.projects.open", { root }), "SERVICE_ERROR");
});
