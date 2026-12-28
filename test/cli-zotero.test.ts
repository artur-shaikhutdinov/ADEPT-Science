// `adept zotero`: what each command sends to the host, and what it says about wrong arguments. The host of this test
// answers `null` to every method, so nothing asks Zotero, the network or the keychain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HostServer } from "../apps/server/src/index.ts";
import { ServiceError, type RpcReqFrame } from "../packages/contracts/src/index.ts";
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
  let answer: () => unknown = () => null;
  t.mock.method(host, "dispatch", async function (this: unknown, conn: unknown, req: RpcReqFrame) {
    if (req.method.startsWith("host.")) return await dispatch.call(this, conn, req);
    sent.push(req);
    return answer();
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
    // The host looks for the receipt under the request ID of `sync-apply`.
    [["sync-apply", root, PLAN], "zotero.sync.apply", { planId: PLAN }, `zotero-${PLAN}`],
    [
      ["sync-apply", root, PLAN, "--resolve-conflicts"],
      "zotero.sync.apply",
      { planId: PLAN, resolveConflicts: true },
      `zotero-${PLAN}`,
    ],
    [["sync-cancel", root, PLAN], "zotero.sync.cancel", { planId: PLAN }, "new"],
    [["sync-receipt", root, PLAN], "zotero.sync.receipt", { planId: PLAN }, "new"],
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

  // A plan with conflicts: the answer names the fields and the option that replaces them. Other refusals stay as they are.
  const conflict = { conflicts: ["title", "doi"] };
  for (const [refusal, message] of [
    [
      new ServiceError("REVIEW_CONFLICT", "Review Zotero field conflicts", conflict),
      /different values for title, doi\. .*: adept zotero sync-apply PROJECT PLAN_ID --resolve-conflicts$/,
    ],
    [new ServiceError("REVIEW_CONFLICT", "Expired Zotero plan"), /^Expired Zotero plan$/],
  ] as const) {
    sent.length = 0;
    answer = () => {
      throw refusal;
    };
    const { status, stderr } = await cli(hostDir, ["zotero", "sync-apply", root, PLAN]);
    assert.equal(status, 1);
    const failure = JSON.parse(stderr);
    assert.equal(failure.code, "REVIEW_CONFLICT");
    assert.match(failure.message, message);
    assert.deepEqual(failure.details, refusal.failure.details);
    assert.deepEqual(
      sent.map(req => req.params),
      [{ planId: PLAN }],
      "the CLI does not try again by itself",
    );
  }

  const usage =
    /^adept zotero status; .*sync-apply PROJECT PLAN_ID \[--resolve-conflicts\]; .*\|sync-receipt PROJECT PLAN_ID$/;
  const wrong: [label: string, args: string[], message: RegExp][] = [
    ["no plan", ["sync-receipt", root], usage],
    ["a misspelled option", ["sync-apply", root, PLAN, "--resolve-conflict"], usage],
    ["the option of another command", ["sync-cancel", root, PLAN, "--resolve-conflicts"], usage],
    ["the option before the plan", ["sync-apply", root, "--resolve-conflicts", PLAN], usage],
    ["more after the option", ["sync-apply", root, PLAN, "--resolve-conflicts", "true"], usage],
    ["no JSON", ["search", root], usage],
    ["text that is no JSON", ["search", root, "z"], /^Expected JSON\. adept zotero/],
    ["no project", ["search"], usage],
    ["no command", [], usage],
  ];
  // No host is started for them.
  const idle = path.join(base, "idle");
  for (const [label, args, message] of wrong) {
    sent.length = 0;
    const { status, stderr } = await cli(idle, ["zotero", ...args]);
    assert.equal(status, 1, label);
    const failure = JSON.parse(stderr);
    assert.equal(failure.code, "INVALID_REQUEST", label);
    assert.match(failure.message, message, label);
    assert.deepEqual(sent, [], label);
    assert.equal(fs.existsSync(idle), false, label);
  }
});
