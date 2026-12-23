// Numbers on the command line. JSON has no NaN, so `adept run-logs PROJECT ATTEMPT stdout abc` sent null, which means
// "left out", and showed the log from the start.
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

/** Runs the CLI without blocking this process: the host of the second test lives in it. */
function cli(hostDir: string, args: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  const env = { ...process.env, ADEPT_HOST_DIR: hostDir };
  return new Promise(resolve => {
    execFile(process.execPath, [CLI, ...args], { env, timeout: 60_000, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ status: err ? 1 : 0, stdout, stderr }),
    );
  });
}

test("text where the CLI takes a number is refused before a host is started", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-cli-numbers-"));
  const hostDir = path.join(base, "host");
  const root = path.join(base, "proj");
  t.after(async () => {
    if (fs.existsSync(hostDir)) await cli(hostDir, ["host-shutdown"]);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const rows: [args: string[], name: string][] = [
    [["run-logs", root, "R1", "stdout", "abc"], "OFFSET"],
    [["run-logs", root, "R1", "stdout", " "], "OFFSET"],
    [["run-logs", root, "R1", "stdout", "0", "64k"], "MAX"],
    [["run-logs", root, "R1", "stdout", "0", "Infinity"], "MAX"],
    [["subscribe", root, "abc"], "AFTER_SEQ"],
    // Only digits, but more than a number can hold.
    [["subscribe", root, "9".repeat(400)], "AFTER_SEQ"],
    [["harness-wire", root, "s1", "abc"], "AFTER_SEQ"],
    [["load", root, "1,000"], "COUNT"],
    [["load", root, "10", "5ms"], "DELAY"],
    [["lines", root, "job", "abc"], "FROM"],
    [["lines", root, "job", "0", "abc"], "LIMIT"],
    [["manuscript", "diff", root, "doc", "abc", "2"], "REVISION_A"],
    [["manuscript", "diff", root, "doc", "1", "abc"], "REVISION_B"],
    [["artifact-get", root, "R1", "T", "--part", "content", "--offset", "abc"], "--offset"],
    [["artifact-get", root, "R1", "T", "--length", "abc"], "--length"],
  ];
  for (const [args, name] of rows) {
    const label = args.filter(a => a !== root).join(" ");
    const { status, stderr } = await cli(hostDir, args);
    assert.equal(status, 1, label);
    const failure = JSON.parse(stderr);
    assert.equal(failure.code, "INVALID_REQUEST", label);
    assert.ok(failure.message.startsWith(`${name} must be a number: `), `${label}: ${failure.message}`);
    assert.equal(fs.existsSync(hostDir), false, `${label}: no host was started`);
  }
});

test("numbers and left out arguments reach the host as before", async t => {
  const { base, root } = await rpcHost(t, () => {});
  const sent: RpcReqFrame[] = [];
  const host = HostServer.prototype as unknown as { dispatch(conn: unknown, req: RpcReqFrame): Promise<unknown> };
  const dispatch = host.dispatch;
  t.mock.method(host, "dispatch", async function (this: unknown, conn: unknown, req: RpcReqFrame) {
    if (req.method.startsWith("host.")) return await dispatch.call(this, conn, req);
    sent.push(req);
    return null;
  });
  const rows: [args: string[], method: string, params: Record<string, unknown>][] = [
    [["run-logs", root, "R1"], "exec.run.logs", { attemptId: "R1", stream: "stdout", byteOffset: 0, maxBytes: 65536 }],
    [
      ["run-logs", root, "R1", "stderr", "3", "4"],
      "exec.run.logs",
      { attemptId: "R1", stream: "stderr", byteOffset: 3, maxBytes: 4 },
    ],
    // An empty argument means left out.
    [
      ["run-logs", root, "R1", "", "", "4"],
      "exec.run.logs",
      { attemptId: "R1", stream: "stdout", byteOffset: 0, maxBytes: 4 },
    ],
    [["subscribe", root, "0"], "journal.subscribe", { afterSequence: 0 }],
    [["subscribe", root, "3"], "journal.subscribe", { afterSequence: 3 }],
    [["harness-wire", root, "s1"], "harness.wire.read", { sessionId: "s1", afterSeq: 0 }],
    [["harness-wire", root, "s1", "7"], "harness.wire.read", { sessionId: "s1", afterSeq: 7 }],
    [["load", root], "jobs.load", { count: 100000, delay: 5 }],
    [["load", root, "", "0"], "jobs.load", { count: 100000, delay: 0 }],
    [["lines", root, "job"], "jobs.lines", { jobId: "job", from: 0, limit: 2000 }],
    [["lines", root, "job", "10", "20"], "jobs.lines", { jobId: "job", from: 10, limit: 20 }],
    [["manuscript", "diff", root, "doc", "1", "2"], "manuscript.revision.diff", { manuscriptId: "doc", a: 1, b: 2 }],
    [
      ["artifact-get", root, "R1", "T", "--offset", "0", "--length", "9", "--encoding", "utf8"],
      "graph.artifact.get",
      { attemptId: "R1", artifactId: "T", offset: 0, length: 9, encoding: "utf8" },
    ],
    [["manuscript-export-preview", root, "--mode", "draft"], "manuscript.export.preview", { mode: "draft" }],
  ];
  for (const [args, method, params] of rows) {
    const label = args.filter(a => a !== root).join(" ");
    sent.length = 0;
    const { status, stderr } = await cli(path.join(base, "host"), args);
    assert.equal(status, 0, `${label}: ${stderr}`);
    assert.deepEqual(
      sent.map(req => [req.method, req.params]),
      [[method, params]],
      label,
    );
  }
});
