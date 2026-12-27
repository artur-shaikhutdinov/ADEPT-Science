// What the host writes to its log when an error reaches no client (R6, #66): one line each, with a code to search for.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StreamHub } from "../apps/server/src/stream-hub.ts";
import { logFailure } from "../packages/contracts/src/index.ts";
import {
  AcpTransport,
  BUILTIN_HARNESS_PROFILES,
  buildHarnessEnv,
  InMemoryKeychainBackend,
} from "../packages/harness/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { rpcHost, seedTurn } from "./rpc-fixture.ts";

function logOf(t: TestContext): string[] {
  const lines: string[] = [];
  t.mock.method(console, "error", (line: string) => lines.push(line));
  return lines;
}

test("an error is one line with the time and its code", t => {
  const log = logOf(t);
  logFailure("SOME_CODE", "The file", new Error("first\r\n  second"));
  logFailure("SOME_CODE", "The file", "text");
  assert.match(log[0], /^\d{4}-\d\d-\d\dT[\d:.]+Z SOME_CODE The file: first second$/);
  assert.match(log[1], /The file: text$/);
});

test("output of a run that cannot be saved is still shown, and the log says it once", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-log-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = logOf(t);
  const hub = new StreamHub(dir);
  fs.mkdirSync(path.join(dir, "streams", "run.log"));
  hub.append("run", "one ");
  hub.append("run", "two");
  await hub.close();
  assert.equal(log.length, 1);
  assert.match(log[0], / STREAM_NOT_SAVED .*run\.log/);
  assert.ok(!log[0].includes("one"));
});

test("a key that the keychain does not give is named in the log, and the variable is used", t => {
  const log = logOf(t);
  const keychain = new InMemoryKeychainBackend();
  t.mock.method(keychain, "get", () => {
    throw new Error("The keychain is locked");
  });
  const codex = BUILTIN_HARNESS_PROFILES.find(profile => profile.id === "codex")!;
  const [ref] = codex.envRefs;
  const { env } = buildHarnessEnv(codex, process.execPath, { [ref]: "from-the-variable" }, keychain);
  assert.equal(env[ref], "from-the-variable");
  assert.ok(
    log.length > 0 && log[0].endsWith(` KEY_NOT_READ ${ref} was not read from the keychain: The keychain is locked`),
  );
  assert.ok(!log.join().includes("from-the-variable"));
});

test("an agent that cannot be ended and a project that does not close are in the log, and the host still stops", async t => {
  const host = await rpcHost(t, seedTurn, {}, { keychain: new InMemoryKeychainBackend() });
  const { project } = host.server.openProject(host.root);
  const profile = {
    id: "acp:mock",
    name: "Mock",
    executable: process.execPath,
    arguments: [MOCK_ACP_SCRIPT],
    envRefs: [],
  };
  const call = (method: string, params: object) => host.send(method, params, { projectId: host.projectId });
  await call("harness.profile.register", { profile });
  await call("harness.session.start", { profileId: profile.id, allowUnverifiedAuth: true });
  const log = logOf(t);
  const { close } = AcpTransport.prototype;
  t.mock.method(AcpTransport.prototype, "close", async function (this: AcpTransport) {
    await close.call(this);
    throw new Error("Access is denied");
  });
  const closeProject = project.close;
  t.mock.method(project, "close", () => {
    closeProject.call(project);
    throw new Error("The disk is gone");
  });
  await host.server.close();
  const codes = log.map(line => line.split(" ")[1]);
  assert.deepEqual(codes, ["AGENT_NOT_ENDED", "PROJECT_NOT_CLOSED"], log.join("\n"));
});
