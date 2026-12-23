// A closed project has given its lock away: late work may read it, but must not write to it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ServiceError } from "../packages/contracts/src/index.ts";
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
