// What `thread.*` must keep while it moves out of `host.ts` (R3, #63): which params reach the thread store and in which
// form, and what the store then answers. That threads survive a restart is in host-server-protocol.test.ts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { HostClient } from "../apps/server/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";
import type { ServiceError } from "../packages/contracts/src/index.ts";
import { rpcHost, seedTurn } from "./rpc-fixture.ts";

async function threadsHost(t: TestContext) {
  const host = await rpcHost(t, seedTurn);
  const meta = { projectId: host.projectId };
  const call = (method: string, params: object = {}) => host.send(method, params, meta);
  /** The code and the message of a request that must fail. */
  const refused = (method: string, params: object = {}) =>
    call(method, params).then(
      () => assert.fail(`${method} must fail`),
      (err: ServiceError) => [err.failure.code, err.failure.message],
    );
  return { ...host, meta, call, refused };
}

test("thread.*: what reaches the store, the same over IPC and WebSocket", async t => {
  const { base, root, server, projectId } = await threadsHost(t);
  const { threads } = server.openProject(root);
  let reached: unknown[] = [];
  for (const name of ["list", "history", "create", "update", "archive", "restore"] as const) {
    t.mock.method(threads, name, (...args: unknown[]) => {
      reached = [name, ...args];
      return [name];
    });
  }
  const items = [{ id: "m1" }];
  const rows: [method: string, params: object, ...reached: unknown[]][] = [
    ["thread.list", {}, "list", false],
    ["thread.list", { includeArchived: true }, "list", true],
    ["thread.list", { includeArchived: null }, "list", false],
    ["thread.history", { threadId: "" }, "history", ""],
    ["thread.history", { threadId: "a" }, "history", "a"],
    ["thread.create", {}, "create", {}],
    [
      "thread.create",
      { title: "T", triage: "pinned", items, threadId: "a" },
      "create",
      { title: "T", triage: "pinned" },
    ],
    ["thread.create", { title: "", triage: "" }, "create", { title: "" }],
    ["thread.create", { title: null, triage: 5 }, "create", {}],
    ["thread.update", { threadId: "" }, "update", "", {}],
    [
      "thread.update",
      { threadId: "a", title: "T", triage: "settled", items, archivedAt: "x" },
      "update",
      "a",
      { title: "T", triage: "settled", items },
    ],
    ["thread.update", { threadId: "a", title: null, triage: null, items: null }, "update", "a", {}],
    ["thread.update", { threadId: "a", title: "", items: [] }, "update", "a", { title: "", items: [] }],
    ["thread.update", { threadId: "a", items, changed: ["m1"] }, "update", "a", { items, changed: ["m1"] }],
    ["thread.update", { threadId: "a", items, changed: [] }, "update", "a", { items, changed: [] }],
    ["thread.archive", { threadId: "" }, "archive", ""],
    ["thread.archive", { threadId: "a", triage: "x" }, "archive", "a"],
    ["thread.restore", { threadId: "" }, "restore", "", undefined],
    ["thread.restore", { threadId: "a", triage: "pinned" }, "restore", "a", "pinned"],
    ["thread.restore", { threadId: "a", triage: null }, "restore", "a", undefined],
    ["thread.restore", { threadId: "a", triage: "nope" }, "restore", "a", undefined],
  ];
  for (const transport of ["ipc", "ws"] as const) {
    const { client } = await HostClient.connect({ hostDir: path.join(base, "host"), transport });
    t.after(() => client.close());
    for (const [method, params, ...expected] of rows) {
      const answer = await client.requestByName<RpcResult>(method, params as Record<string, unknown>, { projectId });
      const label = `${method} ${JSON.stringify(params)} over ${transport}`;
      assert.deepEqual(reached, expected, label);
      assert.deepEqual(answer, method === "thread.list" ? { threads: ["list"] } : [expected[0]], label);
    }
  }
});

test("thread.*: the answers, the file and no journal event", async t => {
  const { root, projectId, call, refused, journal } = await threadsHost(t);
  const events = journal().length;
  const saved = () => JSON.parse(fs.readFileSync(path.join(root, ".adept", "threads.json"), "utf8")).threads;
  const [first] = (await call("thread.list")).threads;
  assert.equal(first.title, "Research Session");
  assert.equal(first.titleIsDefault, true, "a window shows it in its own language (UX-09)");
  const sameName = await call("thread.update", { threadId: first.threadId, title: "Research Session" });
  assert.deepEqual([sameName.title, "titleIsDefault" in sameName], ["Research Session", false], "a name of the user");

  const created = await call("thread.create", { title: " Audit ", triage: "nope" });
  const { threadId, createdAt } = created;
  const plain = { threadId, projectId, title: "Audit", triage: "active", items: [], createdAt, archivedAt: null };
  assert.deepEqual(created, { ...plain, updatedAt: createdAt });
  assert.equal((await call("thread.create")).title, "New Research Thread");

  const items = [{ id: "m1", kind: "user", title: "User", body: "Check R2" }];
  const updated = await call("thread.update", { threadId, title: " ", triage: "settled", items });
  assert.deepEqual(updated, { ...plain, triage: "settled", items, updatedAt: updated.updatedAt });
  assert.deepEqual(await call("thread.history", { threadId }), updated);
  // Taken for "no list", it would replace all messages.
  for (const changed of [null, "m2", 5, {}, [5], ["m2", null]]) {
    const answer = await refused("thread.update", { threadId, items: [{ id: "m2" }], changed });
    assert.deepEqual(answer, ["INVALID_REQUEST", "changed must be an array of item IDs"], JSON.stringify(changed));
  }
  assert.deepEqual(await call("thread.history", { threadId }), updated);

  const archived = await call("thread.archive", { threadId });
  assert.equal(archived.triage, "archived");
  assert.ok(archived.archivedAt);
  const ids = async (params: object = {}) =>
    (await call("thread.list", params)).threads.map((thread: { threadId: string }) => thread.threadId);
  assert.ok(!(await ids()).includes(threadId));
  assert.ok((await ids({ includeArchived: true })).includes(threadId));

  const restored = await call("thread.restore", { threadId });
  assert.deepEqual([restored.triage, restored.archivedAt], ["active", null]);
  assert.equal((await call("thread.restore", { threadId, triage: "pinned" })).triage, "pinned");
  // A bucket that does not exist is none, as in the other methods; "archived" would not restore it.
  for (const triage of ["nope", "", null, 5, ["pinned"], "archived"]) {
    await call("thread.archive", { threadId });
    const back = await call("thread.restore", { threadId, triage });
    assert.deepEqual([back.triage, back.archivedAt], ["active", null], JSON.stringify(triage));
    assert.equal((await call("thread.update", { threadId, triage: "nope" })).triage, "active");
  }
  for (const triage of ["active", "working", "settled", "pinned"]) {
    assert.equal((await call("thread.restore", { threadId, triage })).triage, triage);
  }
  assert.deepEqual(saved(), (await call("thread.list", { includeArchived: true })).threads);

  for (const method of ["thread.history", "thread.update", "thread.archive", "thread.restore"]) {
    assert.deepEqual(await refused(method, { threadId: "zz" }), ["INVALID_REQUEST", "Unknown threadId: zz"], method);
    const empty = await refused(method, { threadId: "" });
    assert.deepEqual(empty, ["INVALID_REQUEST", "Unknown threadId: "], method);
  }
  assert.equal(journal().length, events);
});
