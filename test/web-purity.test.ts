import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import path from "node:path";
import { nodeImports, withImports } from "./import-graph.ts";

const WEB_SRC = path.resolve("apps/web/src");
const FORBIDDEN_PATTERNS = [
  /\b(from|import|import\(|require\()\s*["']electron["'/]/,
  /packages\/(storage|execution|harness|science)\//,
  /apps\/(server|desktop)\//,
];

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkTs(full));
    else if (/\.(ts|tsx)$/.test(ent.name)) out.push(full);
  }
  return out;
}

test("apps/web has zero Node, Electron, storage, execution, harness, or server imports (ADR-001)", () => {
  const files = walkTs(WEB_SRC);
  assert.ok(files.length >= 8, "Expected apps/web/src files");
  for (const file of files) {
    assert.deepEqual(nodeImports(file), [], path.relative(process.cwd(), file));
    const src = fs.readFileSync(file, "utf8");
    for (const re of FORBIDDEN_PATTERNS) {
      assert.equal(re.test(src), false, `Forbidden import ${re} in ${path.relative(process.cwd(), file)}`);
    }
  }
});

test("browser.ts and rpc.ts in packages/contracts and all they import are 100% browser-safe with zero node: imports", () => {
  for (const entry of ["browser.ts", "rpc.ts"]) {
    for (const file of withImports(path.resolve("packages/contracts/src", entry))) {
      assert.deepEqual(nodeImports(file), [], path.relative(process.cwd(), file));
    }
  }
});
