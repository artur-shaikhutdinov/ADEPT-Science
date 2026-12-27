// `adept zotero`: what each command sends to the host, and what it says about wrong arguments. The host of this test
// answers `null` to every method, so nothing asks Zotero, the network or the keychain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HostServer } from "../apps/server/src/index.ts";
import type { RpcReqFrame } from "../packages/contracts/src/index.ts";
import { rpcHost } from "./rpc-fixture.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const PLAN = "00000000-0000-4000-8000-000000000000";

/** Runs the CLI without blocking this process: the host lives in it. */
function cli(hostDir: string, args: string[], input = ""): Promise<{ status: number; stdout: string; stderr: string }> {
  const env = { ...process.env, ADEPT_HOST_DIR: hostDir };
  return new Promise(resolve => {
    const child = execFile(
      process.execPath,
      [CLI, ...args],
      { env, timeout: 60_000, windowsHide: true },
      (err, stdout, stderr) => resolve({ status: err ? 1 : 0, stdout, stderr }),
    );
    child.stdin!.end(input);
  });
}

test("adept zotero: what the commands send, and wrong arguments", async t => {
  const { base, root } = await rpcHost(t, () => {});
  const hostDir = path.join(base, "host");
  const sent: RpcReqFrame[] = [];
  const host = HostServer.prototype as unknown as { dispatch(conn: unknown, req: RpcReqFrame): Promise<unknown> };
  const { dispatch } = host;
  t.mock.method(host, "dispatch", async function (this: unknown, conn: unknown, req: RpcReqFrame) {
    if (req.method.startsWith("host.")) return await dispatch.call(this, conn, req);
    sent.push(req);
    return null;
  });
  const query = { connection: { channel: "desktop", library: "users/0" }, query: "z" };
  const json = JSON.stringify(query);
  /** The ID of a request, if the outcome of the command depends on it. */
  const idOf = (req: RpcReqFrame) => {
    const id = req.meta?.requestId;
    return id === `zotero-${PLAN}` ? id : /^[0-9a-f-]{36}$/.test(String(id)) ? "new" : id;
  };

  const good: [args: string[], method: string, params: object, requestId: unknown][] = [
    [["status"], "zotero.status", {}, undefined],
    [["search", root, json], "zotero.search", query, "new"],
    [["collections", root, json], "zotero.collections", query, "new"],
    [["changes", root, json], "zotero.changes", query, "new"],
    [["material.list", root, json], "zotero.material.list", query, "new"],
    [["pdf.list", root, json], "zotero.pdf.list", query, "new"],
    [["pdf.import", root, json], "zotero.pdf.import", query, "new"],
    [["sync-preview", root, json], "zotero.sync.preview", query, "new"],
    [["sync-apply", root, PLAN], "zotero.sync.apply", { planId: PLAN }, "new"],
    [["sync-cancel", root, PLAN], "zotero.sync.cancel", { planId: PLAN }, "new"],
    [["sync-receipt", root, `{"planId":"${PLAN}"}`], "zotero.sync.receipt", { planId: PLAN }, "new"],
  ];
  for (const [args, method, params, requestId] of good) {
    sent.length = 0;
    const { status, stderr } = await cli(hostDir, ["zotero", ...args]);
    assert.equal(status, 0, `${args[0]}: ${stderr}`);
    assert.deepEqual(
      sent.map(req => [req.method, req.params, idOf(req)]),
      [[method, params, requestId]],
      args[0],
    );
  }
  sent.length = 0;
  const key = "k".repeat(24);
  assert.equal((await cli(hostDir, ["zotero", "connect"], `${key}\n`)).status, 0);
  assert.deepEqual(
    sent.map(req => [req.method, req.params]),
    [["zotero.connect", { key }]],
  );

  const wrong: [label: string, args: string[], code: string, message: RegExp][] = [
    ["a plan ID", ["sync-receipt", root, PLAN], "TRANSPORT_ERROR", /JSON/],
    ["no plan", ["sync-receipt", root], "TRANSPORT_ERROR", /JSON/],
    ["no JSON", ["search", root], "TRANSPORT_ERROR", /JSON/],
    ["text that is no JSON", ["search", root, "z"], "TRANSPORT_ERROR", /JSON/],
    ["no project", ["search"], "TRANSPORT_ERROR", /./],
    ["no command", [], "TRANSPORT_ERROR", /./],
  ];
  for (const [label, args, code, message] of wrong) {
    sent.length = 0;
    const { status, stderr } = await cli(hostDir, ["zotero", ...args]);
    assert.equal(status, 1, label);
    const failure = JSON.parse(stderr);
    assert.equal(failure.code, code, label);
    assert.match(failure.message, message, label);
    assert.deepEqual(sent, [], label);
  }
});
