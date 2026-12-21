import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { normalize, deny } from "../src/harness.ts";
for (const name of ["codex", "kimi"] as const)
  test("replay sanitized " + name + " live packets", () => {
    const trace = JSON.parse(readFileSync(new URL("../fixtures/" + name + "-trace.json", import.meta.url), "utf8"));
    assert.equal(trace.streamed, true);
    assert.equal(trace.cancelled, true);
    assert.equal(trace.approval, "observed and declined");
    assert.ok(trace.counts.approval > 0 && trace.samples.some((s: any) => s.normalized === "approval"));
    assert.ok(trace.samples.some((s: any) => s.normalized === "text"));
    for (const sample of trace.samples) {
      assert.equal(normalize(name, sample.packet), sample.normalized);
      if (sample.normalized === "approval")
        assert.deepEqual(
          deny(name, sample.packet).result,
          name === "kimi" ? { outcome: { outcome: "cancelled" } } : { decision: "decline" },
        );
    }
  });
