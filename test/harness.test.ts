// @story US-107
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

// Packets come from a vendor CLI (scripts/probe.ts): a method or params of an unexpected type is "other", not a throw.
test("odd packets normalize to other", () => {
  const odd = [
    { id: 1, method: 5 },
    { id: 1, method: ["item/tool/requestApproval"] },
    { id: 1, method: { endsWith: 1 } },
    { method: "session/update", params: null },
    { method: "session/update", params: "agent_message_chunk" },
    { method: "session/update", params: { update: [] } },
    { method: "session/update", params: { update: { sessionUpdate: 1 } } },
    {},
  ];
  for (const name of ["codex", "kimi"] as const)
    for (const packet of odd)
      // The packets are typed loosely on purpose: JSON from a CLI can hold any of these.
      assert.equal(normalize(name, JSON.parse(JSON.stringify(packet))), "other", name + " " + JSON.stringify(packet));
});
