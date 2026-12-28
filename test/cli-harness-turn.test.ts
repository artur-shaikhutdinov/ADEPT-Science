// @story US-113, US-120
// What `adept harness-turn PROJECT JSON` refuses itself: a permission mode for a session that is there, and a field that it
// does not know. Neither gets to the host, so only the CLI can say that it would not count.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HostServer } from "../apps/server/src/index.ts";
import type { RpcReqFrame } from "../packages/contracts/src/index.ts";
import { rpcHost } from "./rpc-fixture.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

/** Runs a command of the CLI without blocking this process: the host of the second test lives in it. */
function cli(hostDir: string, ...args: string[]): Promise<{ status: number; stderr: string }> {
  const env = { ...process.env, ADEPT_HOST_DIR: hostDir };
  return new Promise(resolve => {
    const options = { env, timeout: 60_000, windowsHide: true };
    execFile(process.execPath, [CLI, ...args], options, (err, _stdout, stderr) =>
      resolve({ status: err ? 1 : 0, stderr }),
    );
  });
}

test("harness-turn refuses a mode for a session that is there and an unknown field, before a host is started", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-cli-turn-"));
  t.after(async () => {
    // None, if the test passes.
    const started = fs.readdirSync(base).filter(name => name.startsWith("host-"));
    await Promise.all(started.map(name => cli(path.join(base, name), "host-shutdown")));
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const root = path.join(base, "proj");
  const both = /^permissionMode is not for a turn: .* leave out sessionId to start a new session$/;
  const rows: [args: string[], message: RegExp][] = [
    ...["supervised", "full", "", 0].map((permissionMode): [string[], RegExp] => [
      [root, JSON.stringify({ sessionId: "s1", permissionMode, prompt: "Derive" })],
      both,
    ]),
    ...["permisionMode", "permission_mode", "mode", "mutating"].map((name): [string[], RegExp] => [
      [root, JSON.stringify({ profileId: "acp:mock", [name]: "supervised", prompt: "Derive" })],
      new RegExp(`^Unknown field: ${name}\\. The fields are sessionId, prompt, `),
    ]),
    ...["{", "null", "[]", '"Derive"'].map((json): [string[], RegExp] => [
      [root, json],
      /^Expected a JSON turn payload$/,
    ]),
    [[root], /^adept harness-turn PROJECT JSON$/],
  ];
  await Promise.all(
    rows.map(async ([args, message], i) => {
      const hostDir = path.join(base, `host-${i}`);
      const { status, stderr } = await cli(hostDir, "harness-turn", ...args);
      assert.equal(status, 1, args[1]);
      const failure = JSON.parse(stderr);
      assert.equal(failure.code, "INVALID_REQUEST", args[1]);
      assert.match(failure.message, message);
      assert.equal(fs.existsSync(hostDir), false, `${args[1]}: no host was started`);
    }),
  );
});

test("harness-turn sends the mode with the start of a session, and a turn without one", async t => {
  const { base, root } = await rpcHost(t, () => {});
  const sent: RpcReqFrame[] = [];
  const host = HostServer.prototype as unknown as { dispatch(conn: unknown, req: RpcReqFrame): Promise<unknown> };
  const dispatch = host.dispatch;
  t.mock.method(host, "dispatch", async function (this: unknown, conn: unknown, req: RpcReqFrame) {
    if (req.method.startsWith("host.")) return await dispatch.call(this, conn, req);
    sent.push(req);
    return { sessionId: "new" };
  });
  const send = (sessionId: string) => ["harness.turn.send", { sessionId, prompt: "Derive", awaitCompletion: true }];
  const start = ["harness.session.start", { profileId: "acp:mock", model: null, permissionMode: "supervised" }];
  const rows: [payload: object, requests: unknown[]][] = [
    [{ sessionId: "s1", prompt: "Derive" }, [send("s1")]],
    [{ sessionId: "s1", permissionMode: null, prompt: "Derive" }, [send("s1")]],
    [{ profileId: "acp:mock", permissionMode: "supervised", prompt: "Derive" }, [start, send("new")]],
    [{ sessionId: null, profileId: "acp:mock", permissionMode: "supervised", prompt: "Derive" }, [start, send("new")]],
  ];
  for (const [payload, requests] of rows) {
    sent.length = 0;
    const { status, stderr } = await cli(path.join(base, "host"), "harness-turn", root, JSON.stringify(payload));
    assert.equal(status, 0, stderr);
    assert.deepEqual(
      sent.map(req => [req.method, req.params]),
      requests,
      JSON.stringify(payload),
    );
  }
});
