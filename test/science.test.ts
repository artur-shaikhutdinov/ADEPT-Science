import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project } from "../src/storage.ts";
import { demo } from "../src/science.ts";
test("scientific review and restore include the failed unit conversion [US-030][US-031][US-083]", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "Осциллятор P0 "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const p = new Project(path.join(root, "project"));
  try {
    const s = await demo(p);
    assert.equal(s.accepted, "R1");
    const [r1, bad, r2] = s.attempts;
    assert.equal(r1.freshness, "stale");
    assert.equal(r1.primaryValue, Math.PI);
    assert.equal(r2.review, "pending");
    assert.ok(Math.abs(r2.primaryValue! - (2 * Math.PI) / 3) < 1e-12);
    assert.ok(r2.checks!.every(c => c.passed));
    assert.ok(!bad.checks![1].passed);
    for (const [attempt, old] of [
      ["unit-error", "R1"],
      ["R2", "other"],
    ]) {
      assert.throws(() =>
        p.commit({
          requestId: "invalid",
          type: "Accepted",
          data: { attempt, expectedTarget: p.target, expectedAccepted: old },
        }),
      );
    }
    const archive = path.join(root, "portable.json"),
      dest = path.join(root, "new");
    p.archive(archive);
    Project.restore(archive, dest);
    const restored = new Project(dest);
    try {
      assert.deepEqual(restored.summary(), s);
      for (const r of s.attempts) assert.deepEqual(restored.evidence(r.id), p.evidence(r.id));
      restored.commit({
        requestId: "publish-R2",
        type: "Accepted",
        data: { attempt: "R2", expectedTarget: p.target, expectedAccepted: "R1" },
      });
      assert.equal(restored.accepted, "R2");
    } finally {
      restored.close();
    }
  } finally {
    p.close();
  }
});
