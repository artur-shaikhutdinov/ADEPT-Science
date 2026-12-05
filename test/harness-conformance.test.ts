import { test } from "node:test";
import assert from "node:assert/strict";
import type { HarnessProfile } from "../packages/contracts/src/index.ts";
import { BUILTIN_HARNESS_PROFILES } from "../packages/harness/src/index.ts";
import {
  MOCK_ACP_SCRIPT,
  MOCK_CODEX_SCRIPT,
  runHarnessConformance,
} from "../packages/harness-conformance/src/index.ts";

test("ACP harness conformance suite passes all 7 checks on custom ACP profile", async () => {
  const customAcp: HarnessProfile = {
    id: "acp:conformance-mock",
    name: "Conformance Mock ACP",
    transport: "acp",
    builtin: false,
    executable: process.execPath,
    arguments: [MOCK_ACP_SCRIPT],
    envRefs: [],
    tier: "experimental",
  };

  const report = await runHarnessConformance(customAcp);
  assert.equal(
    report.passed,
    true,
    `ACP conformance failed: ${JSON.stringify(report.checks, null, 2)}`,
  );
  assert.equal(report.checks.length, 7);
  for (const check of report.checks) {
    assert.equal(check.passed, true, `Check ${check.check} failed: ${check.detail}`);
  }
});

test("Codex app-server conformance suite passes all 7 checks", async () => {
  const codexBase = BUILTIN_HARNESS_PROFILES.find(p => p.id === "codex")!;
  const mockCodex: HarnessProfile = {
    ...codexBase,
    executable: process.execPath,
    arguments: [MOCK_CODEX_SCRIPT],
  };

  const report = await runHarnessConformance(mockCodex);
  assert.equal(
    report.passed,
    true,
    `Codex conformance failed: ${JSON.stringify(report.checks, null, 2)}`,
  );
  assert.equal(report.checks.length, 7);
  for (const check of report.checks) {
    assert.equal(check.passed, true, `Check ${check.check} failed: ${check.detail}`);
  }
});
