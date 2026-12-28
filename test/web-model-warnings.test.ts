import assert from "node:assert/strict";
import { test } from "node:test";
import { repeatedModelWarnings } from "../apps/web/src/lib/turnCards.ts";

// UX-08: that a model is unconfirmed is said once, not on every reply, and never left out when something is new.

const user = (id: string) => ({ id, kind: "user", title: "RESEARCH · Kimi", body: "" }) as never;
const reply = (id: string, title: string, provenance: object = {}) =>
  ({
    id,
    kind: "assistant",
    title,
    body: "",
    modelProvenance: { requestedModel: "k2", resolvedModel: null, verified: false, ...provenance },
  }) as never;
const repeated = (...items: never[]) => [...repeatedModelWarnings(items)];

test("the first reply with an unconfirmed model says so, and the next ones only in their details", () => {
  assert.deepEqual(
    repeated(user("u1"), reply("a1", "Kimi · k2"), user("u2"), reply("a2", "Kimi · k2"), reply("a3", "Kimi · k2")),
    ["a2", "a3"],
  );
});

test("another agent, model or reason is said again, also after a confirmed reply", () => {
  const first = reply("a1", "Kimi · k2");
  assert.deepEqual(repeated(first, reply("a2", "Codex · k2")), []);
  assert.deepEqual(repeated(first, reply("a2", "Kimi · k2", { requestedModel: "k3" })), []);
  assert.deepEqual(repeated(first, reply("a2", "Kimi · k2", { resolvedModel: "k1" })), []);
  assert.deepEqual(repeated(first, reply("a2", "Kimi · k2", { warning: "the agent refused k2" })), []);
  assert.deepEqual(repeated(first, reply("a2", "Kimi · k2", { verified: true }), reply("a3", "Kimi · k2")), []);
});

test("a confirmed model keeps its mark on every reply", () => {
  const verified = { verified: true, resolvedModel: "k2" };
  assert.deepEqual(repeated(reply("a1", "Kimi · k2", verified), reply("a2", "Kimi · k2", verified)), []);
});
