import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { environmentManager } from "../apps/server/src/environment-manager.ts";
import { dataHost } from "./data-fixture.ts";

test("only local IPC can request preparation of a trusted environment", async t => {
  const { ipc, ws } = await dataHost(t);
  const command = { engine: "julia", action: { kind: "plan" }, operationId: randomUUID() };
  assert.equal((await ws.refused("environment.manage", { command }))[0], "UNAUTHORIZED");
  assert.equal(
    (
      await ipc.refused("environment.manage", { command: { ...command, action: { kind: "plan", root: "external" } } })
    )[0],
    "INVALID_REQUEST",
  );
  const { trusted } = await ipc.call("environment.list", {});
  if (!trusted) assert.equal((await ipc.refused("environment.manage", { command }))[0], "UNAUTHORIZED");
  else assert.equal((await ipc.call("environment.manage", { command })).kind, "plan");
});

test("a cancelled environment job is scoped to its initiating project and releases its lock", async t => {
  const { server } = await dataHost(t);
  const manage = environmentManager();
  const host = server.hostDir;
  const command = { engine: "julia" as const, operationId: randomUUID(), action: { kind: "plan" as const } };
  const cancel = { ...command, action: { kind: "cancel" as const } };
  const trust = () => {};
  await assert.rejects(
    manage(host, "a", command, () => {
      throw Error("untrusted");
    }),
    /untrusted/,
  );
  const plan = await manage(host, "a", command, trust);
  assert.ok(plan.kind === "plan");
  assert.ok(plan.estimatedBytes > 0 && plan.availableBytes >= 0);
  assert.ok(plan.sources.some(s => s.includes("julialang-s3.julialang.org")));
  assert.ok(!JSON.stringify(plan).includes(host));
  const pending = manage(host, "a", command, trust);
  await assert.rejects(manage(host, "b", cancel, trust), /Unknown operation/);
  await assert.rejects(manage(host, "b", command, trust), /busy/);
  assert.equal((await manage(host, "a", cancel, trust)).kind, "cancelled");
  assert.equal((await pending).kind, "cancelled");
  assert.deepEqual(await manage(host, "b", { ...command, action: { kind: "versions" } }, trust), {
    kind: "versions",
    items: [],
  });
});
