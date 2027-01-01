import { scienceAccess, revokeScienceAccess } from "../packages/harness/src/mcp-access.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ScienceWorkerClient } from "../packages/science/src/index.ts";
import { createScienceMcpServer } from "../packages/science/src/mcp.ts";
import type { ServiceError } from "../packages/contracts/src/index.ts";

const mcpEntry = fileURLToPath(new URL("../packages/science/src/mcp.ts", import.meta.url));

test("ScienceWorkerClient verifies SymPy CAS, Pint SI units, and SciPy oscillator ODE (k=4, k=9, and unit error) [US-030][US-031][US-032][US-061]", async () => {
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

test("packages/science MCP stdio server exposes verified tools via @modelcontextprotocol/sdk [US-110]", async t => {
  const transportId = {};
  t.after(() => revokeScienceAccess(transportId));
  const grant = await scienceAccess(
    transportId,
    { sessionId: "s", projectId: "p", threadId: null, parentSessionId: null, worktreeId: null },
    () => true,
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpEntry],
    env: grant,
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

    // The agent sees in the schema that a misspelled field is refused, and which fields a mode needs.
    for (const tool of listed.tools) assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    const cas = listed.tools.find(tool => tool.name === "adept_cas_verify")!;
    for (const side of ["lhs", "rhs"])
      assert.match(JSON.stringify(cas.inputSchema.properties?.[side]), /Required for the mode identity/);
    revokeScienceAccess(transportId);
    const blocked = await client.callTool({ name: "adept_numeric_compare", arguments: { left: 1, right: 1 } });
    assert.equal(blocked.isError, true);
    assert.match(JSON.stringify(blocked.content), /Science MCP session unavailable/);
  } finally {
    await client.close();
  }
});

test("MCP tools: a missing or misspelled field is refused, and the worker is not asked", async t => {
  const calls: [string, unknown][] = [];
  const worker = new ScienceWorkerClient();
  t.mock.method(worker, "call", async (action: string, params: unknown) => {
    calls.push([action, JSON.parse(JSON.stringify(params))]);
    return { passed: true };
  });
  const server = createScienceMcpServer(worker);
  const client = new Client({ name: "test", version: "0" });
  const [here, there] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(there), client.connect(here)]);
  t.after(() => client.close());

  const input = { name: "R", value: 100, uncertainty: 1 };
  const law = { formula: "R", inputs: [input] };
  const sides = { lhs: "x", rhs: "y", symbols: ["x", "y"] };
  const convert = { mode: "convert", value: 5, fromUnit: "m", toUnit: "km" };
  const data = { x: [1, 2, 3], y: [2, 4, 6] };
  const both = [{ left: "R", right: "S", r: 0 }];
  // A text is what the refusal says, an object what the worker gets.
  for (const [tool, args, expected] of [
    ["adept_cas_verify", sides, sides],
    ["adept_cas_verify", { ...sides, mode: "identity" }, sides],
    ["adept_cas_verify", { mode: "oscillator", massKg: 2 }, { mode: "oscillator", massKg: 2 }],
    ["adept_cas_verify", {}, 'lhs is required with the mode "identity"\nrhs is required with the mode "identity"'],
    ["adept_cas_verify", { lhs: "x" }, 'rhs is required with the mode "identity"'],
    ["adept_cas_verify", { lhs: " ", rhs: "0" }, 'lhs is required with the mode "identity"'],
    ["adept_cas_verify", { lhs: "x", rsh: "y" }, 'Unrecognized key: "rsh"'],
    ["adept_cas_verify", { ...sides, massKg: 2 }, 'massKg is not used with the mode "identity"'],
    ["adept_cas_verify", { mode: "oscillator", lhs: "x" }, 'lhs is not used with the mode "oscillator"'],
    ["adept_cas_verify", { mode: "oscillator", massKG: 2 }, 'Unrecognized key: "massKG"'],
    ["adept_units_check", convert, convert],
    ["adept_units_check", { massKg: 2 }, { mode: "oscillator", massKg: 2 }],
    ["adept_units_check", { ...convert, toUnit: undefined }, 'toUnit is required with the mode "convert"'],
    ["adept_units_check", { ...convert, massUnit: "gram" }, 'massUnit is not used with the mode "convert"'],
    // Without its mode this was a check of the default oscillator.
    ["adept_units_check", { ...convert, mode: undefined }, 'value is not used with the mode "oscillator"'],
    ["adept_units_check", { trajectoryUnits: "mm" }, 'Unrecognized key: "trajectoryUnits"'],
    ["adept_oscillator_solve", { stiffness: 9 }, 'Unrecognized key: "stiffness"'],
    ["adept_numeric_compare", { left: 1, right: 2, tol: 0 }, 'Unrecognized key: "tol"'],
    ["adept_numeric_compare", { left: 1 }, "at right"],
    ["adept_numeric_compare", { left: [], right: [] }, "At least one number is required at left"],
    ["adept_numeric_compare", { left: [1], right: [] }, "At least one number is required at right"],
    ["adept_numeric_compare", { left: [0], right: [0] }, { left: [0], right: [0], atol: 1e-9, rtol: 1e-7 }],
    ["adept_metrology_propagate", { ...law, samples: 500 }, 'Unrecognized key: "samples"'],
    ["adept_metrology_propagate", { ...law, inputs: [{ ...input, units: "m" }] }, 'Unrecognized key: "units"'],
    ["adept_metrology_propagate", { ...law, correlations: [{ ...both[0], rho: 1 }] }, 'Unrecognized key: "rho"'],
    [
      "adept_metrology_propagate",
      { ...law, inputs: [{ ...input, distribution: "student_t" }] },
      "The distribution student_t needs a dof above 2",
    ],
    ["adept_metrology_fit", { ...data, sigma: [1, 1, 1] }, 'Unrecognized key: "sigma"'],
    ["adept_metrology_audit_units", { source: "", code: "" }, 'Unrecognized key: "code"'],
  ] as [string, Record<string, unknown>, object | string][]) {
    calls.length = 0;
    const answer = await client.callTool({ name: tool, arguments: args });
    const label = `${tool} ${JSON.stringify(args)}`;
    const text = (answer.content as { text: string }[])[0].text;
    if (typeof expected === "string") {
      assert.equal(answer.isError, true, label);
      assert.ok(text.includes(expected), `${label}: ${text}`);
      assert.deepEqual(calls, [], label);
    } else {
      assert.equal(answer.isError, undefined, `${label}: ${text}`);
      assert.deepEqual(calls[0][1], expected, label);
    }
  }
});

test("numericCompare: an empty list is refused, and the worker is not asked", async t => {
  const worker = new ScienceWorkerClient();
  const call = t.mock.method(worker, "call", async () => ({ passed: true }));
  for (const [left, right, side] of [
    [[], [], "left"],
    [[], 1, "left"],
    [[1], [], "right"],
  ] as [number[], number | number[], string][])
    await assert.rejects(worker.numericCompare({ left, right }), ({ failure }: ServiceError) => {
      assert.deepEqual([failure.code, failure.message], ["INVALID_REQUEST", `${side} must have at least one number`]);
      return true;
    });
  assert.equal(call.mock.callCount(), 0);
  assert.equal((await worker.numericCompare({ left: [0], right: 0 })).passed, true);
});

test("units audit: it passes only if it has checked something, and an agent can see the difference", async () => {
  const worker = new ScienceWorkerClient();
  const audits = [
    ["", "nothing_to_check", 0],
    ["# only a comment\n", "nothing_to_check", 0],
    ["x = 1\ny = x + 2\n", "nothing_to_check", 0],
    // A quantity with a unit, but no operation of which the audit could judge both sides.
    ["length_m = 2.0\n", "nothing_to_check", 0],
    ["a = length_m + 3\nb = length_m - offset\n", "nothing_to_check", 0],
    // Pint has units, and the audit does not read them.
    ["import pint\nu = pint.UnitRegistry()\nx = 2 * u.meter + 3 * u.second\n", "nothing_to_check", 0],
    ["a = length_m + width_m\n", "passed", 1],
    ["area = length_m * width_m\nv = length_m / t\nz = a + b\n", "passed", 2],
    ["a = length_m + time_s\n", "failed", 1],
    ["import math\na = math.exp(length_m)\n", "failed", 1],
    ["a = temp_c * 2\n", "failed", 1],
    ["a = (", "failed", 0],
  ] as const;
  const found = await Promise.all(audits.map(([source]) => worker.auditUnits({ source })));
  for (const [i, [source, status, checkedOperations]] of audits.entries()) {
    assert.deepEqual(
      [found[i].status, found[i].checkedOperations, found[i].passed],
      [status, checkedOperations, status === "passed"],
      source,
    );
    assert.equal(found[i].errorCount > 0, status === "failed", source);
  }

  const client = new Client({ name: "test", version: "0" });
  const [here, there] = InMemoryTransport.createLinkedPair();
  await Promise.all([createScienceMcpServer(worker).connect(there), client.connect(here)]);
  try {
    const tool = (await client.listTools()).tools.find(({ name }) => name === "adept_metrology_audit_units");
    assert.match(tool?.description ?? "", /nothing_to_check is not a pass/);
    const answer = await client.callTool({ name: "adept_metrology_audit_units", arguments: { source: "" } });
    const { passed, status } = JSON.parse((answer.content as { text: string }[])[0].text);
    assert.deepEqual([passed, status], [false, "nothing_to_check"]);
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
