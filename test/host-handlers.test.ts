// The table of the handler families in apps/server/src/handlers (R3, #63).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeUnmapped } from "../apps/server/src/handlers/shared.ts";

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
