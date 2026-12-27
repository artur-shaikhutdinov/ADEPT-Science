// `rpcMethods` is the spread of the families in `packages/contracts/src/rpc/`. In a spread, the last of two methods with
// the same name wins silently.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as rpc from "../packages/contracts/src/rpc.ts";

const FAMILIES = new URL("../packages/contracts/src/rpc/", import.meta.url);

test("every method of the RPC map is in one family, and every family is in the map", async () => {
  const methods: string[] = [];
  for (const file of fs.readdirSync(FAMILIES)) {
    if (file === "shared.ts") continue;
    const exported: Record<string, object> = await import(new URL(file, FAMILIES).href);
    const name = file.replace(".ts", "Methods");
    assert.ok(exported[name], `rpc/${file} must export ${name}`);
    methods.push(...Object.keys(exported[name]));
  }
  assert.deepEqual(methods.sort(), Object.keys(rpc.rpcMethods).sort());
});

test("rpc.ts does not pass on the helpers of the families", () => {
  assert.deepEqual(Object.keys(rpc).sort(), [
    "RPC_COMMON_ERRORS",
    "comparisonSnapshotInput",
    "isRpcMethod",
    "parseRpcParams",
    "rpcMethods",
  ]);
});
