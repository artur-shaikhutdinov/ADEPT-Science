// @story US-001, US-042, US-080, US-083, US-121, US-122
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { Project } from "../src/storage.ts";
const worker = fileURLToPath(new URL("./crash-worker.ts", import.meta.url));
for (const point of ["intent", "object", "event", "index", "ack"])
  test("process death at " + point, t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT проба "));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const root = path.join(tmp, "project");
    function run(fail = "") {
      const r = spawnSync(process.execPath, [worker, root, fail], { encoding: "utf8" });
      assert.equal(r.status, fail ? 73 : 0, r.stderr);
    }
    run(point);
    let p = new Project(root);
    try {
      assert.equal(p.jobs.size, 1);
      assert.equal(p.results.size, ["intent", "object"].includes(point) ? 0 : 1);
      assert.throws(() => new Project(root), /locked|busy/i);
    } finally {
      p.close();
    }
    run();
    run();
    fs.unlinkSync(path.join(root, ".adept", "index.sqlite"));
    p = new Project(root);
    const file = path.join(tmp, "export.json"),
      dest = path.join(tmp, "restored");
    try {
      assert.equal(p.events.length, 3);
      assert.throws(
        () => p.commit({ requestId: "start", type: "TargetChanged", data: { target: p.target } }),
        /identity conflict/,
      );
      p.commit({
        requestId: "accept",
        type: "Accepted",
        data: { attempt: "R1", expectedAccepted: null, expectedTarget: p.target },
      });
      p.archive(file);
      Project.restore(file, dest);
      const restored = new Project(dest);
      try {
        assert.deepEqual(restored.events, p.events);
        assert.deepEqual(restored.evidence("R1"), p.evidence("R1"));
        assert.deepEqual(restored.summary(), p.summary());
      } finally {
        restored.close();
      }
      const bad = JSON.parse(fs.readFileSync(file, "utf8"));
      delete bad.objects[bad.events[0].data.target];
      fs.writeFileSync(file, JSON.stringify(bad));
      assert.throws(() => Project.restore(file, path.join(tmp, "broken")));
      assert.equal(fs.existsSync(path.join(tmp, "broken")), false);
    } finally {
      p.close();
    }
  });
