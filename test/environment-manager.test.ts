import { existsSync } from "node:fs";
import { join } from "node:path";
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

for (const engine of ["python", "lean4"] as const) {
  test(engine + " previews pinned dependencies and rejects installation with a stale digest", async t => {
    const { server } = await dataHost(t);
    const manage = environmentManager();
    const command = { engine, operationId: randomUUID(), action: { kind: "plan" as const } };
    const trust = () => {};
    const host = server.hostDir;
    const plan = await manage(host, "project", command, trust);
    assert.ok(plan.kind === "plan");
    assert.ok(plan.packages.some(p => p.startsWith(engine === "python" ? "ipykernel==" : "Lake ")));
    assert.ok(plan.sources.some(s => /[a-f0-9]{64}/.test(s)));
    assert.ok(!JSON.stringify(plan).includes(host));
    await assert.rejects(
      manage(host, "project", { ...command, action: { kind: "install", planDigest: "0".repeat(64) } }, trust),
      /Review the toolchain/,
    );
    assert.deepEqual(
      await manage(host, "project", command, trust).then(p => p.kind === "plan" && p.planDigest),
      plan.planDigest,
    );
    assert.equal(existsSync(join(host, "toolchains")), false);
  });
}

test("Desktop lock selection is local to R and cannot be submitted over WebSocket", async t => {
  const { server, ws } = await dataHost(t);
  const manage = environmentManager();
  const action = { kind: "renv" as const };
  const command = { engine: "r" as const, operationId: randomUUID(), action };
  await assert.rejects(
    manage(server.hostDir, "paper", command, () => {}),
    /Select renv.lock/,
  );
  await assert.rejects(
    manage(server.hostDir, "paper", { ...command, engine: "julia", action: { ...action, file: "ignored" } }, () => {}),
    /Select renv.lock/,
  );
  assert.equal(
    (await ws.refused("environment.manage", { command: { ...command, action: { ...action, file: "ignored" } } }))[0],
    "UNAUTHORIZED",
  );
});
