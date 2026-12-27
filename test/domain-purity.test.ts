import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyDomainEvent,
  buildProjectSummary,
  createProjectState,
  validateDomainEvent,
} from "../packages/domain/src/index.ts";
import { canonical, digest, type EventRecord } from "../packages/contracts/src/index.ts";
import { findImportCycle, nodeImports } from "./import-graph.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function readAllTs(dir: string): { file: string; source: string }[] {
  const out: { file: string; source: string }[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...readAllTs(full));
    else if (entry.name.endsWith(".ts")) {
      out.push({ file: path.relative(repoRoot, full), source: fs.readFileSync(full, "utf8") });
    }
  }
  return out;
}

test("packages/domain has zero Node I/O imports and respects ADR-001 dependency DAG", () => {
  const domainFiles = readAllTs(path.join(repoRoot, "packages/domain/src"));
  assert.ok(domainFiles.length > 0);
  for (const { file, source } of domainFiles) {
    assert.deepEqual(nodeImports(path.join(repoRoot, file)), [], `${file} must not import Node modules`);
    assert.doesNotMatch(
      source,
      /packages\/(storage|execution)|src\/(storage|service)/,
      `${file} must only depend on contracts`,
    );
    assert.doesNotMatch(source, /\bDate\.now\s*\(|\bnew\s+Date\s*\(/, `${file} must not read wall clock`);
  }

  const contractFiles = readAllTs(path.join(repoRoot, "packages/contracts/src"));
  for (const { file, source } of contractFiles) {
    assert.doesNotMatch(source, /\.\.\/(domain|storage|execution)/, `${file} must have zero internal deps`);
  }

  const storageFiles = readAllTs(path.join(repoRoot, "packages/storage/src"));
  for (const { file, source } of storageFiles) {
    assert.doesNotMatch(source, /\.\.\/execution/, `${file} must not depend on execution`);
  }
});

test("packages/contracts and packages/domain have no import cycle, type imports included", () => {
  const files = ["packages/contracts/src", "packages/domain/src"].flatMap(dir => readAllTs(path.join(repoRoot, dir)));
  const cycle = findImportCycle(files.map(({ file }) => path.join(repoRoot, file)));
  assert.equal(cycle.map(file => path.relative(repoRoot, file)).join(" -> "), "");
});

test("an import cycle is found with its files in order, also over a type import and a barrel", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-cycle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cycleOf = (sources: Record<string, string>) => {
    const files = Object.keys(sources).map(name => path.join(dir, name));
    for (const file of files) fs.writeFileSync(file, sources[path.basename(file)]);
    return findImportCycle(files).map(file => path.basename(file));
  };
  const uses = (name: string) => `import {\n  x,\n} from "./${name}";\n`;

  assert.deepEqual(cycleOf({ "a.ts": uses("b.ts") + uses("c.ts"), "b.ts": uses("c.ts"), "c.ts": "" }), []);
  assert.deepEqual(cycleOf({ "a.ts": uses("b.ts"), "b.ts": 'import type { A } from "./a.ts";' }), [
    "a.ts",
    "b.ts",
    "a.ts",
  ]);
  // The first file only leads to the cycle.
  assert.deepEqual(
    cycleOf({ "a.ts": uses("b.ts"), "b.ts": uses("c.ts"), "c.ts": 'export * from "./d.ts";', "d.ts": uses("b.ts") }),
    ["b.ts", "c.ts", "d.ts", "b.ts"],
  );
});

test("domain reducers are pure and deterministic across identical event replays", () => {
  const projectId = "11111111-2222-3333-4444-555555555555";
  const makeEvent = (seq: number, requestId: string, type: string, data: Record<string, unknown>): EventRecord => {
    const fingerprint = digest(canonical({ type, data }));
    const base = {
      schema: 2 as const,
      projectId,
      eventId: `evt-${seq}`,
      actor: "researcher",
      seq,
      requestId,
      type,
      data,
      fingerprint,
    };
    return { ...base, checksum: digest(canonical(base)) };
  };
  const h = digest("sample");
  const events: EventRecord[] = [
    makeEvent(1, "req-1", "TargetChanged", { target: h }),
    makeEvent(2, "req-2", "RunRequested", { attempt: "A1", target: h, source: h, environment: h }),
    makeEvent(3, "req-3", "AttemptChunkCommitted", {
      attempt: "A1",
      stream: "stdout",
      chunkIndex: 0,
      byteOffset: 0,
      byteLength: 5,
      digest: h,
    }),
    makeEvent(4, "req-4", "AttemptTerminal", {
      attempt: "A1",
      outcome: "completed",
      exitCode: 0,
      signal: null,
      reason: "ok",
    }),
  ];

  const runOnce = () => {
    const state = createProjectState(projectId);
    for (const e of events) {
      validateDomainEvent(state, e);
      applyDomainEvent(state, e);
    }
    return buildProjectSummary(state);
  };

  const first = runOnce();
  const second = runOnce();
  assert.deepEqual(first, second);
  assert.equal(first.sequence, 4);
  assert.equal(first.attempts[0].execution, "completed");
});
