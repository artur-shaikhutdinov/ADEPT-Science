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

test("a method has its handler in the file with the name of its family", async () => {
  for (const file of fs.readdirSync(FAMILIES)) {
    if (file === "shared.ts") continue;
    // The host answers its own methods, so they have no file among the handlers.
    const handlers = file === "host.ts" ? "../apps/server/src/host.ts" : `../apps/server/src/handlers/${file}`;
    const text = fs.readFileSync(new URL(handlers, import.meta.url), "utf8");
    const family: Record<string, object> = await import(new URL(file, FAMILIES).href);
    const keys = new Set(Array.from(text.matchAll(/^ {4,6}"([\w.]+)":/gm), match => match[1]));
    const handled = Object.keys(rpc.rpcMethods).filter(name => keys.has(name));
    assert.deepEqual(handled.sort(), Object.keys(family[file.replace(".ts", "Methods")]).sort(), file);
  }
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
