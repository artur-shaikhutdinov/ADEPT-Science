import { migrateArchive } from "../scripts/migrate-science-v2.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bindingId, reviewCommand } from "../src/review.ts";
import { digest } from "../src/contracts.ts";
import { Project } from "../src/storage.ts";

test("review validates scope, preconditions and rejection reason", () => {
  const cmd = {
    projectId: "test",
    requestId: "publish-R1",
    bindingId,
    candidate: "R2",
    decision: "Rejected",
    expectedAccepted: null,
    expectedTarget: "rev",
    reason: "units",
  };
  assert.deepEqual(reviewCommand(cmd), cmd);
  for (const change of [
    { bindingId: "other" },
    { decision: "Accepted" },
    { expectedAccepted: undefined },
    { requestId: 1 },
    { actor: "someone" },
    { expectedTarget: "" },
  ]) {
    assert.throws(() => reviewCommand({ ...cmd, ...change }), { message: "Invalid review fields" });
  }
});

test("P0 archives retain original event bytes and receive a stable project identity", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-legacy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = digest("input");
  const data = { target };
  const event = {
    schema: 1,
    seq: 1,
    type: "TargetChanged",
    data,
    requestId: "old/target",
    fingerprint: digest(JSON.stringify({ data, type: "TargetChanged" })),
  };
  const archive = path.join(root, "old.json"),
    project = path.join(root, "project");
  fs.writeFileSync(
    archive,
    JSON.stringify({ schema: 1, events: [event], objects: { [target]: Buffer.from("input").toString("base64") } }),
  );
  assert.throws(() => Project.restore(archive, project));
  migrateArchive(archive, project);
  const p = new Project(project);
  try {
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(project, ".adept-before-v2/events/seg-000001.ndjson"), "utf8")),
      event,
    );
    assert.equal(p.events[0].schema, 2);
    p.commit({ requestId: "next", type: "TargetChanged", data });
    p.archive(path.join(root, "new.json"));
    Project.restore(path.join(root, "new.json"), path.join(root, "copy"));
    const copy = new Project(path.join(root, "copy"));
    try {
      assert.equal(copy.projectId, p.projectId);
      assert.deepEqual(copy.events, p.events);
    } finally {
      copy.close();
    }
  } finally {
    p.close();
  }
});
