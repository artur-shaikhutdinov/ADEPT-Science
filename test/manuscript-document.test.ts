import { verifyPublication } from "../apps/server/src/publication.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Project } from "../packages/storage/src/index.ts";
import { runOscillatorWorkflow } from "../packages/science/src/worker.ts";
import { paperRpc } from "../apps/server/src/paper.ts";
test("E: two linked results remain frozen until an atomic author decision, export and replay", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-paper-"));
  let p = new Project(path.join(dir, "project"));
  t.after(() => {
    p.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  let seq = 0;
  const id = { manuscriptId: "doc" };
  const read = () => paperRpc(p, "manuscript.document.get", id);
  const run = (method: string, args = {}) => {
    const { revision, baseDigest } = read();
    return paperRpc(
      p,
      "manuscript." + method,
      { ...id, expectedRevision: revision, baseDigest, ...args },
      "cmd" + ++seq,
    );
  };
  const accept = (attempt: string) =>
    p.commit({
      type: "Accepted",
      requestId: "approve-" + attempt,
      data: { attempt, expectedTarget: p.target, expectedAccepted: p.accepted },
    });
  await runOscillatorWorkflow(p, { attemptId: "R1", stiffnessNm: 4 });
  accept("R1");
  paperRpc(
    p,
    "manuscript.document.create",
    {
      ...id,
      document: { title: "Test", text: "Period " },
      expectedRevision: 0,
    },
    "create",
  );
  const keys = ["period", "trajectory"];
  for (const key of keys)
    run("bind", { binding: { key, attemptId: "R1", artifactId: key } });
  assert.equal(read().allowed, true);
  assert.match(read().rendered, /3\.14159/);
  await runOscillatorWorkflow(p, { attemptId: "R2", stiffnessNm: 9 });
  assert.equal(read().allowed, false);
  assert.throws(() => run("export", { dest: path.join(dir, "final") }));
  assert.match(
    run("export.source", { format: "tex", mode: "draft" }).content,
    /DRAFT/,
  );
  assert.throws(() => run("export.source", { format: "tex", mode: "final" }));
  accept("R2");
  run("proposeUpdate", { keys });
  assert.match(read().rendered, /3\.14159/);
  const offered = read();
  run("keepPrevious", { key: "period" });
  assert.equal(read().proposals.length, 1);
  assert.equal(read().allowed, false);
  assert.throws(() =>
    paperRpc(
      p,
      "manuscript.applyChangeSet",
      {
        ...id,
        expectedRevision: offered.revision,
        baseDigest: offered.baseDigest,
        keys,
      },
      "lost-race",
    ),
  );
  run("proposeUpdate", { key: "period" });
  run("document.duplicate", {
    newId: "historic",
    title: "Historical comparison",
  });
  const historical = () =>
    paperRpc(p, "manuscript.document.get", { manuscriptId: "historic" });
  const old = historical();
  paperRpc(
    p,
    "manuscript.markHistorical",
    {
      manuscriptId: "historic",
      keys,
      expectedRevision: old.revision,
      baseDigest: old.baseDigest,
      reason: "Compare runs at original stiffness",
    },
    "historic",
  );
  assert.equal(historical().allowed, true);
  assert.match(historical().rendered, /historical R1/);
  assert.throws(() => run("applyChangeSet", { keys: ["period", "bad"] }));
  assert.equal(read().proposals.length, 2);
  run("applyChangeSet", { keys });
  assert.match(read().rendered, /2\.094/);
  assert(read().allowed);
  run("export", { dest: path.join(dir, "final") });
  assert.match(
    fs.readFileSync(path.join(dir, "final", "manuscript.md"), "utf8"),
    /asset-\w+\.svg/,
  );
  const snapshot = paperRpc(p, "publication.list", {})[0];
  assert.ok(
    verifyPublication(path.join(dir, "final"), snapshot.hashes).verified,
  );
  fs.appendFileSync(path.join(dir, "final", "manuscript.md"), "!");
  assert.throws(
    () => verifyPublication(path.join(dir, "final")),
    /Digest mismatch/,
  );
  const historicSnapshot = historical();
  const last = read();
  p.close();
  p = new Project(path.join(dir, "project"));
  assert.deepEqual(read(), last);
  assert.deepEqual(historical(), historicSnapshot);
  run("revision.restore", { revision: offered.revision });
  const pending = read();
  const changed = p.json({ stiffnessNm: 16 });
  p.commit({
    type: "TargetChanged",
    requestId: "third-target",
    data: { target: changed },
  });
  assert.throws(() => run("applyChangeSet", { keys }));
  assert.equal(read().baseDigest, pending.baseDigest);
  assert.deepEqual(historical(), historicSnapshot);
  p.verify();
});
