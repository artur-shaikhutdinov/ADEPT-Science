import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import path from "node:path";

const WEB_SRC = path.resolve("apps/web/src");
const FORBIDDEN_PATTERNS = [
  /from\s+["']node:/,
  /from\s+["']electron["']/,
  /require\(\s*["'](node:|electron)/,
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
    const src = fs.readFileSync(file, "utf8");
    for (const re of FORBIDDEN_PATTERNS) {
      assert.equal(re.test(src), false, `Forbidden import ${re} in ${path.relative(process.cwd(), file)}`);
    }
  }
});

/** The file and every file that it takes in, directly or through another one. */
function withImports(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const [, target] of fs.readFileSync(file, "utf8").matchAll(/(?:from|import|import\()\s*["'](\.[^"']+)["']/g)) {
    withImports(path.resolve(path.dirname(file), target), seen);
  }
  return seen;
}

test("packages/contracts/src/browser.ts and all it imports are 100% browser-safe with zero node: imports", () => {
  for (const file of withImports(path.resolve("packages/contracts/src/browser.ts"))) {
    const src = fs.readFileSync(file, "utf8");
    const name = path.relative(process.cwd(), file);
    assert.equal(/from\s+["']node:/.test(src), false, name);
    assert.equal(/require\(\s*["']node:/.test(src), false, name);
  }
});
