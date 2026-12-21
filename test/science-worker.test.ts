import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ScienceWorkerClient } from "../packages/science/src/index.ts";

const mcpEntry = fileURLToPath(new URL("../packages/science/src/mcp.ts", import.meta.url));

test("ScienceWorkerClient verifies SymPy CAS, Pint SI units, and SciPy oscillator ODE (k=4, k=9, and unit error)", async () => {
  const worker = new ScienceWorkerClient();

  const env = await worker.environment();
  assert.ok(env.sympy);
  assert.ok(env.scipy);
  assert.ok(env.numpy);
  assert.ok(env.pint);

  // 1. SymPy CAS identity & oscillator verification
  const casOsc = await worker.verifyOscillatorCas({ massKg: 1, stiffnessNm: 4 });
  assert.equal(casOsc.passed, true);
  assert.ok(Math.abs(casOsc.period - Math.PI) < 1e-12);

  const casId = await worker.verifyIdentityCas({
    lhs: "sin(x)**2 + cos(x)**2",
    rhs: "1",
    symbols: ["x"],
  });
  assert.equal(casId.passed, true);
  assert.equal(casId.status, "passed");

  // 1b. Safe AST SymPy parser rejects code injection and respects explicit assumptions (real default vs positive)
  await assert.rejects(
    worker.verifyIdentityCas({ lhs: "__import__('os').system('echo pwn')", rhs: "0", symbols: [] }),
    /Unsupported|Unknown|syntax/i,
  );
  await assert.rejects(
    worker.verifyIdentityCas({ lhs: "open('/etc/passwd')", rhs: "0", symbols: [] }),
    /Unsupported|Unknown|syntax/i,
  );
  await assert.rejects(
    worker.verifyIdentityCas({ lhs: "().__class__", rhs: "0", symbols: [] }),
    /Unsupported|Unknown|syntax/i,
  );

  const sqrtReal = await worker.verifyIdentityCas({
    lhs: "sqrt(x**2)",
    rhs: "x",
    symbols: ["x"],
  });
  assert.equal(sqrtReal.passed, false, "sqrt(x^2) = x must fail for arbitrary real x");

  const sqrtPos = await worker.verifyIdentityCas({
    lhs: "sqrt(x**2)",
    rhs: "x",
    symbols: ["x"],
    assumptions: { x: "positive" },
  });
  assert.equal(sqrtPos.passed, true, "sqrt(x^2) = x must pass for positive x");

  // 2. Pint SI dimensional unit check: valid vs dimensionality error vs mm/m scale error
  const unitsOk = await worker.checkUnits({ massKg: 1, stiffnessNm: 9, trajectoryUnit: "meter" });
  assert.equal(unitsOk.passed, true);
  assert.ok(Math.abs(Number(unitsOk.period) - (2 * Math.PI) / 3) < 1e-12);

  const unitsBadDim = await worker.checkUnits({
    mode: "convert",
    value: 1,
    fromUnit: "kilogram",
    toUnit: "second",
  });
  assert.equal(unitsBadDim.passed, false);

  const unitsScaleErr = await worker.checkUnits({
    massKg: 1,
    stiffnessNm: 4,
    trajectoryUnit: "millimeter",
    expectedLengthUnit: "meter",
  });
  assert.equal(unitsScaleErr.passed, false);

  // 3. Full oscillator solve: valid k=9 vs seeded unit error
  const r2 = await worker.solveOscillator({ massKg: 1, stiffnessNm: 9 });
  assert.ok(Math.abs(r2.period - (2 * Math.PI) / 3) < 1e-12);
  assert.equal(r2.checks.length, 3);
  assert.equal(
    r2.checks.every(c => c.passed),
    true,
  );

  const bad = await worker.solveOscillator({ massKg: 1, stiffnessNm: 4, seedUnitError: true });
  const pintCheck = bad.checks.find(c => c.engine === "units");
  const odeCheck = bad.checks.find(c => c.engine === "ode");
  assert.equal(pintCheck?.passed, false, "Pint SI units check must catch seeded unit error");
  assert.equal(odeCheck?.passed, false, "SciPy ODE check must catch seeded unit error");
});

test("packages/science MCP stdio server exposes verified tools via @modelcontextprotocol/sdk", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpEntry],
    stderr: "pipe",
  });
  const client = new Client({ name: "adept-v04-test", version: "0.0.1" });
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    const names = listed.tools.map(t => t.name).sort();
    assert.deepEqual(names, [
      "adept_cas_verify",
      "adept_metrology_audit_units",
      "adept_metrology_fit",
      "adept_metrology_propagate",
      "adept_numeric_compare",
      "adept_oscillator_solve",
      "adept_units_check",
    ]);

    const res = await client.callTool({
      name: "adept_units_check",
      arguments: { mode: "oscillator", massKg: 1, stiffnessNm: 9, trajectoryUnit: "meter" },
    });
    const text = (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? "{}";
    const parsed = JSON.parse(text);
    assert.equal(parsed.passed, true);
    assert.ok(Math.abs(parsed.period - (2 * Math.PI) / 3) < 1e-12);
  } finally {
    await client.close();
  }
});

test("runOscillatorWorkflow is idempotent on legacy V-05 journals without Request identity conflict for R1/target", async t => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { Project } = await import("../packages/storage/src/index.ts");
  const { runOscillatorWorkflow } = await import("../packages/science/src/index.ts");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-legacy-r1-"));
  const p = new Project(root);
  t.after(() => {
    p.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  });

  // Seed a legacy V-05 R1 attempt whose R1/target payload was `{ k: 4 }` (different from V-04 caseData)
  const legacyTarget = p.json({ k: 4 });
  const legacySource = p.put(Buffer.from("# legacy solver\n"));
  const legacyEnv = p.json({ python: "3.14" });
  const legacyArtifact = p.put(Buffer.from("<svg/>"));
  p.commit({ requestId: "R1/target", type: "TargetChanged", data: { target: legacyTarget } });
  p.commit({
    requestId: "R1/start",
    type: "RunRequested",
    data: { attempt: "R1", target: legacyTarget, source: legacySource, environment: legacyEnv },
  });
  p.finishV2("R1/finish", {
    schema: 2,
    attempt: { attemptId: "R1", inputRevision: legacyTarget, source: legacySource, environment: legacyEnv },
    bindingId: "oscillator.period",
    sourceDigest: legacySource,
    environmentDigest: legacyEnv,
    inputDigests: {},
    primaryArtifactId: "T",
    artifacts: [
      {
        artifactSchemaVersion: 2,
        artifactId: "T",
        kind: "quantity",
        label: "T",
        unit: "s",
        value: Math.PI,
        digest: legacyArtifact,
      },
    ],
    execution: {
      engineId: "adept.script.node",
      engineVersion: process.version,
      entrypoint: "fixture.mjs",
      sourceDigest: legacySource,
      environmentDigest: legacyEnv,
    },
    reproducibility: {
      criterion: "numerical",
      atol: 1e-9,
      rtol: 1e-9,
      conditions: ["deterministic_local"],
      environmentDigest: legacyEnv,
      seeds: {},
      knownNondeterminism: [],
    },
    checks: [{ name: "CAS residual", criterion: "== 0", observed: 0, passed: true }],
  });

  // Calling runOscillatorWorkflow on R1 must NOT throw REQUEST_ID_REUSED!
  const ev = await runOscillatorWorkflow(p, { attemptId: "R1", stiffnessNm: 4, updateTarget: true });
  assert.equal(ev.manifest.attempt.attemptId, "R1");
  assert.ok((ev.verifications?.length ?? 0) >= 1);
});
