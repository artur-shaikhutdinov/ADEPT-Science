// The table of the handler families in apps/server/src/handlers (R3, #63).
import { test } from "node:test";
import assert from "node:assert/strict";
import { findUnmapped, mergeUnmapped, type UnmappedRule } from "../apps/server/src/handlers/shared.ts";

test("mergeUnmapped: keeps every handler, and refuses a method that has two or that is in the RPC method map", () => {
  const list = () => "list";
  const status = () => "status";
  assert.deepEqual(mergeUnmapped({ "a.list": list }, {}, { "b.status": status }), {
    "a.list": list,
    "b.status": status,
  });
  assert.throws(() => mergeUnmapped({ "a.list": list }, { "a.list": status }), /Two handlers for the method a\.list/);
  assert.throws(() => mergeUnmapped({ "exec.run.start": list }), /exec\.run\.start is in the RPC method map/);
  // A name that every object inherits is not a duplicate.
  assert.equal(mergeUnmapped({ toString: list }).toString, list);
});

test("findUnmapped: the exact name first, then the first rule that matches the method and its params", () => {
  const own = () => "own";
  const withId = () => "with an ID";
  const other = () => "other";
  const rules: UnmappedRule[] = [
    { matches: (method, p) => method.startsWith("a.") && Boolean(p.id), handler: withId },
    { matches: method => method.startsWith("a."), handler: other },
  ];
  const find = (method: string, p = {}) => findUnmapped({ "a.own": own }, rules, method, p);
  assert.equal(find("a.own", { id: 1 }), own);
  assert.equal(find("a.more", { id: 1 }), withId);
  assert.equal(find("a.more"), other);
  assert.equal(find("b.more", { id: 1 }), undefined);
  // A name that every object inherits is not a handler.
  assert.equal(find("toString"), undefined);
});
