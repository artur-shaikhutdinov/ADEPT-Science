// A closed project has given its lock away: late work may read it, but must not write to it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { ServiceError } from "../packages/contracts/src/index.ts";
import { WatchedProcess } from "./watched-process.ts";
import { HarnessManager, ProfileStore } from "../packages/harness/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { seedResults } from "./rpc-fixture.ts";

/** `open` opens the project again and again; the test closes what it can, the rest is closed at its end. */
function tempProject(t: { after: (fn: () => unknown) => void }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-closed-project-"));
  const root = path.join(base, "proj");
  const opened: Project[] = [];
  t.after(() => {
    for (const project of opened) project.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const open = () => {
    const project = new Project(root);
    opened.push(project);
    return project;
  };
  return { root, open };
}

const notOpen = (err: ServiceError) => err.failure?.code === "PROJECT_NOT_OPEN";
const target = (project: Project, k: number) =>
  project.commit({ requestId: `k${k}`, type: "TargetChanged", data: { target: project.json({ k }) } });

/** The files of the project with their contents. SQLite files are left out: the open owner locks them. */
function files(root: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of fs.readdirSync(path.join(root, ".adept"), { recursive: true }).map(String).sort()) {
    const file = path.join(root, ".adept", name);
    if (!/\.sqlite/.test(name) && fs.statSync(file).isFile()) found[name] = fs.readFileSync(file, "base64");
  }
  return found;
}

test("a closed project writes nothing while its next owner works, and the journal stays readable", t => {
  const { root, open } = tempProject(t);
  const old = open();
  seedResults(old);
  const known = old.json({ k: 4 });
  const first = target(old, 1);
  old.close();

  const next = open();
  target(next, 2);
  const before = files(root);

  const digest = old.json({ k: 1 });
  const late = { requestId: "late", type: "TargetChanged" as const, data: { target: digest } };
  assert.throws(() => old.commit(late), notOpen);
  assert.throws(() => old.commit(late), notOpen, "the second attempt gets the same answer");
  assert.throws(() => old.put(Buffer.from("new bytes")), notOpen);
  old.checkpoint();
  old.close();
  assert.deepEqual(files(root), before);

  // Reads, the digest of an object that exists and the answer to a repeated request need no write.
  assert.equal(old.json({ k: 4 }), known);
  assert.equal(old.commit({ requestId: "k1", type: "TargetChanged", data: { target: digest } }).seq, first.seq);
  assert.equal(old.evidence("R0").manifest.primaryArtifactId, "T");
  assert.equal(old.verify().sequence, first.seq);

  target(next, 3);
  next.close();
  assert.equal(open().events.length, first.seq + 2);
});

test("close() reports that the index failed to close, but releases the project lock", t => {
  const { open } = tempProject(t);
  const project = open();
  (project as unknown as { index: DatabaseSync }).index.close();
  assert.throws(() => project.close(), /not open/);

  open();
});

/** A manager for the project with one agent, whose process ID is written to `pidFile`. */
function mockHarness(project: Project) {
  const dir = path.dirname(project.root);
  const pidFile = path.join(dir, "agent.pid");
  const script = path.join(dir, "agent.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
if (!process.argv.includes("--version")) fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
await import(${JSON.stringify(pathToFileURL(MOCK_ACP_SCRIPT).href)});\n`,
  );
  const profiles = new ProfileStore(path.join(dir, "host"));
  profiles.register({
    id: "acp:mock",
    name: "Mock ACP",
    builtin: false,
    tier: "experimental",
    transport: "acp",
    executable: process.execPath,
    arguments: [script],
    envRefs: [],
  });
  const harness = new HarnessManager(project, profiles);
  const start = () =>
    harness.startSession({ profileId: "acp:mock", permissionMode: "supervised", allowUnverifiedAuth: true });
  return {
    harness,
    start,
    agent: () => new WatchedProcess(Number(fs.readFileSync(pidFile, "utf8")), fs.statSync(pidFile).mtimeMs),
  };
}

test("an agent that starts while its project closes is stopped", async t => {
  const { open } = tempProject(t);
  const project = open();
  const { start, agent } = mockHarness(project);
  const session = start();
  project.close();
  await assert.rejects(session, notOpen);
  const started = agent();
  const alive = started.runs;
  started.kill();
  assert.equal(alive, false);
});

// The test runner reports an unhandled rejection as a failure of the test; in the host it would end the process.
test("a turn that ends after its project closed does not end the process", async t => {
  const { open } = tempProject(t);
  const project = open();
  const { harness, start } = mockHarness(project);
  const { sessionId } = await start();
  await harness.sendTurn({ sessionId, prompt: "Reply with OK" });
  project.close();
  for (let i = 0; i < 200 && harness.hasActiveTurns(); i++) await pause(50);
  assert.equal(harness.hasActiveTurns(), false);
  assert.equal(project.events.at(-1)?.type, "TurnStarted");
  await harness.closeAll();
});
