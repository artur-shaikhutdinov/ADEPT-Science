// The messages of an agent are kept once, and their logs do not grow without a limit (#206).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { InMemoryKeychainBackend } from "../packages/harness/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { agentProject } from "./agent-fixture.ts";
import { rpcHost, seedTurn } from "./rpc-fixture.ts";

const MB = 1024 * 1024;

test("the host writes the messages of an agent only to the log of its session, and leaves older logs alone", async t => {
  const host = await rpcHost(t, seedTurn, {}, { keychain: new InMemoryKeychainBackend() });
  const { project } = host.server.openProject(host.root);
  const streams = path.join(project.dir, "streams");
  fs.mkdirSync(streams, { recursive: true });
  fs.writeFileSync(path.join(streams, "wire-older.log"), "older");
  const call = (method: string, params: object) => host.send(method, params, { projectId: host.projectId });
  const profile = {
    id: "acp:mock",
    name: "Mock",
    executable: process.execPath,
    arguments: [MOCK_ACP_SCRIPT],
    envRefs: [],
  };
  await call("harness.profile.register", { profile });
  const { sessionId } = await call("harness.session.start", { profileId: profile.id, allowUnverifiedAuth: true });
  await call("harness.turn.send", { sessionId, prompt: "Derive", awaitCompletion: true });
  assert.ok((await call("harness.wire.read", { sessionId })).records.length > 0);
  await host.server.closeProject(host.projectId);
  assert.deepEqual(fs.readdirSync(streams).sort(), ["harness", "wire-older.log"]);
  assert.equal(fs.readFileSync(path.join(streams, "wire-older.log"), "utf8"), "older");
});

test("the log of a session goes on in a new file between two turns, and never within one", async t => {
  const { manager, project, start } = agentProject(t).open();
  const { sessionId } = await start();
  const file = path.join(project.dir, "streams", "harness", `${sessionId}.ndjson`);
  const turnsIn = () => new Set(manager.readWire(sessionId, 0, 100_000).map(r => r.turnId));
  const grow = () =>
    fs.appendFileSync(file, JSON.stringify({ sessionId, seq: 1e6, turnId: "long", packet: "x".repeat(9 * MB) }) + "\n");
  const send = async (prompt: string) => {
    const turn = await manager.sendTurn({ sessionId, prompt, awaitCompletion: false });
    return turn.turnId;
  };
  const ended = async () => {
    while (manager.hasActiveTurns()) await new Promise(resolve => setTimeout(resolve, 10));
  };

  const running = await send("[SLOW] count");
  grow();
  await manager.cancelTurn(sessionId, running);
  await ended();
  assert.equal(fs.existsSync(file + ".old"), false, "not within the turn");
  assert.deepEqual(turnsIn(), new Set(["session-init", running, "long"]));

  const second = await send("Derive");
  await ended();
  assert.ok(fs.statSync(file).size < MB);
  assert.deepEqual(turnsIn(), new Set(["session-init", running, "long", second]), "the file before it is still read");
  const third = await send("Derive");
  await ended();
  assert.ok(turnsIn().has(running), "only a file above the limit is replaced");

  grow();
  const fourth = await send("Derive");
  await ended();
  assert.deepEqual(turnsIn(), new Set([second, third, "long", fourth]), "the oldest records are gone");
  assert.deepEqual(fs.readdirSync(path.dirname(file)).length, 2);
});

test("the oldest logs of a project are deleted above the limit, but not of a session that is live", async t => {
  const { manager, project, start } = agentProject(t).open();
  const { sessionId } = await start();
  const dir = path.join(project.dir, "streams", "harness");
  /** A file without contents takes no space, and has its size nevertheless. */
  const log = (name: string, size: number, age: number) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "", { flag: "a" });
    fs.truncateSync(file, size);
    const at = Date.now() / 1000 - age;
    fs.utimesSync(file, at, at);
  };
  log(`${sessionId}.ndjson`, 100 * MB, 1000);
  log("oldest.ndjson.old", 100 * MB, 900);
  log("notes.txt", 100 * MB, 800);
  log("older.ndjson", 100 * MB, 700);
  log("new.ndjson", 10 * MB, 600);
  const other = await start();
  assert.deepEqual(
    fs.readdirSync(dir).sort(),
    [`${sessionId}.ndjson`, `${other.sessionId}.ndjson`, "new.ndjson", "notes.txt", "older.ndjson"].sort(),
  );
  await manager.closeAll();
});
