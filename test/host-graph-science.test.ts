// What `graph.*`, `science.*` and `project.rerunVerify` must keep while they move out of `host.ts` (R3, #63): which params
// they read, what they refuse and in which order, and what they hand to the science worker. The test answers instead of
// Python, so the results do not depend on this computer.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { ServiceError } from "../packages/contracts/src/index.ts";
import { ScienceWorkerClient } from "../packages/science/src/index.ts";
import type { Project } from "../packages/storage/src/index.ts";
import { rpcHost, seedResults, type Meta } from "./rpc-fixture.ts";

const SVG = "<svg>figure</svg>";
const ENVIRONMENT = { python: "test" };
const INPUTS = {
  massKg: 1,
  stiffnessNm: 4,
  displacementM: 1,
  velocityMs: 0,
  toleranceM: 1e-6,
  seedUnitError: false,
};

/** Adds result `attempt`: a period in `unit` with a figure, as a run of `engineId`. */
function seedRun(project: Project, attempt: string, unit: string, engineId: "script" | "oscillator" | "calibration") {
  const source = project.put(fs.readFileSync(new ScienceWorkerClient().workerPath));
  const environment = project.json(ENVIRONMENT);
  const target = project.json(INPUTS);
  project.commit({ requestId: `${attempt}/target`, type: "TargetChanged", data: { target } });
  project.commit({
    requestId: `${attempt}/run`,
    type: "RunRequested",
    data: { attempt, target, source, environment },
  });
  project.finishV2(`${attempt}/finish`, {
    schema: 2,
    attempt: { attemptId: attempt, inputRevision: target, source, environment },
    bindingId: "oscillator.period",
    sourceDigest: source,
    environmentDigest: environment,
    inputDigests: {},
    primaryArtifactId: "T",
    artifacts: [
      {
        artifactSchemaVersion: 2,
        artifactId: "T",
        kind: "quantity",
        label: "T",
        unit,
        value: 3,
        digest: project.put(Buffer.from("3")),
      },
      {
        artifactSchemaVersion: 2,
        artifactId: "F",
        kind: "figure",
        label: "F",
        mediaType: "image/svg+xml",
        origin: "image",
        digest: project.put(Buffer.from(SVG)),
      },
    ],
    execution: {
      engineId: engineId === "script" ? "adept.script.node" : `adept.science.${engineId}`,
      engineVersion: "2",
      entrypoint: "science_worker.py",
      sourceDigest: source,
      environmentDigest: environment,
    },
    reproducibility: {
      criterion: "numerical",
      atol: 1e-9,
      rtol: 1e-9,
      conditions: ["deterministic_local"],
      environmentDigest: environment,
      seeds: {},
      knownNondeterminism: [],
    },
    checks: [{ name: "reference", criterion: "absolute error", observed: 0, passed: true }],
  });
}

/** A host with results R0 to R6 (seconds, no figure) and what `more` adds. */
async function graphHost(t: TestContext, more: (project: Project) => void = () => {}) {
  const host = await rpcHost(t, project => {
    seedResults(project);
    more(project);
  });
  const meta = { projectId: host.projectId };
  const call = (method: string, params: object = {}, requestId?: string) =>
    host.send(method, params, requestId ? { ...meta, requestId } : meta);
  /** The code and the message of a request that must fail. */
  const refused = (method: string, params: object, requestMeta: Meta = meta) =>
    host.send(method, params, requestMeta).then(
      () => assert.fail(`${method} must fail`),
      (err: ServiceError) => [err.failure.code, err.failure.message],
    );
  return { ...host, meta, call, refused };
}

/** Replaces a method of the science worker and notes the params it gets. */
function answer(t: TestContext, method: keyof ScienceWorkerClient, result: () => unknown) {
  const calls: unknown[][] = [];
  t.mock.method(ScienceWorkerClient.prototype, method as "call", (...args: unknown[]) => {
    calls.push(args);
    return Promise.resolve().then(result);
  });
  return calls;
}

test("graph.artifact*: lists artifacts, and finds one only by attempt, ID and digest", async t => {
  const { call, refused, projectId } = await graphHost(t);
  const all = await call("graph.artifacts.list");
  assert.equal(all.total, 7);
  const [first] = all.items;
  assert.deepEqual(first, {
    projectId,
    attemptId: "R0",
    inputRevision: first.inputRevision,
    artifactId: "T",
    digest: first.digest,
    label: "T",
    kind: "quantity",
  });
  const page = await call("graph.artifacts.list", { offset: 5 });
  assert.deepEqual([page.items.length, page.total], [2, 7]);
  assert.equal((await call("graph.artifacts.list", { offset: -5 })).items.length, 7);
  assert.deepEqual(await call("graph.artifacts.list", { attemptId: "R3" }), { items: [all.items[3]], total: 1 });
  assert.deepEqual(await call("graph.artifacts.list", { attemptId: "none" }), { items: [], total: 0 });

  const key = { attemptId: "R0", artifactId: "T", digest: first.digest };
  const described = await call("graph.artifact.describe", key);
  assert.equal(described.artifact.digest, first.digest);
  assert.deepEqual(described.lineage, await call("graph.lineage.get", { attemptId: "R0" }));
  assert.deepEqual(
    await call("graph.artifact.lineage", key),
    await call("graph.lineage.get", { nodeId: "artifact:R0:T" }),
  );
  for (const method of ["graph.artifact.describe", "graph.artifact.lineage"])
    for (const params of [
      { ...key, digest: "0".repeat(64) },
      { ...key, artifactId: "U" },
      { ...key, attemptId: "" },
    ])
      assert.deepEqual(await refused(method, params), ["ARTIFACT_NOT_FOUND", "Unknown artifact"], method);
  assert.equal((await refused("graph.artifact.get", { ...key, attemptId: "" }))[0], "ATTEMPT_NOT_FOUND");
});

test("project.evidence and graph.evidence.get: the same answer, by attemptId or resultId, with the figure", async t => {
  const { call, refused } = await graphHost(t, project => seedRun(project, "FIG", "s", "script"));
  const evidence = await call("project.evidence", { attemptId: "FIG", resultId: "R0" });
  assert.equal(evidence.manifest.attempt.attemptId, "FIG");
  assert.equal(evidence.svg, SVG);
  assert.deepEqual(evidence.lineage, await call("graph.lineage.get", { attemptId: "FIG" }));
  assert.deepEqual(await call("graph.evidence.get", { resultId: "FIG" }), evidence);
  assert.equal((await call("graph.evidence.get", { attemptId: "R0" })).svg, undefined);
});

test("project.evidence and graph.evidence.get: an attempt without a result is not found", async t => {
  const { refused } = await graphHost(t, project => {
    const data = {
      target: project.json(INPUTS),
      source: project.json("source"),
      environment: project.json(ENVIRONMENT),
    };
    project.commit({ requestId: "OPEN/run", type: "RunRequested", data: { attempt: "OPEN", ...data } });
  });
  for (const method of ["project.evidence", "graph.evidence.get"])
    for (const attemptId of ["none", "OPEN"])
      assert.deepEqual(await refused(method, { attemptId }), ["ATTEMPT_NOT_FOUND", "No committed result for attempt"]);
});

test("graph.impact: refuses unknown fields, and names the project as the request did", async t => {
  const { call, refused, root, send } = await graphHost(t);
  const { sequence } = await call("graph.snapshot");
  const impact = await send("graph.impact", { nodeId: "attempt:R0" }, { projectId: root });
  assert.deepEqual(impact, { projectId: root, sequence, nodeId: "attempt:R0", affected: impact.affected });
  assert.ok(Array.isArray(impact.affected));
  assert.deepEqual(await refused("graph.impact", { nodeId: "none" }), ["INVALID_REQUEST", "Unknown graph node"]);
  const closed = { projectId: "closed" };
  assert.equal((await refused("graph.impact", { nodeId: "attempt:R0", more: 1 }))[0], "INVALID_REQUEST");
  assert.equal((await refused("graph.impact", { nodeId: "attempt:R0" }, closed))[0], "PROJECT_NOT_OPEN");
});

test("graph.query, graph.node.get, graph.lineage.get: which params they read", async t => {
  const { call, refused } = await graphHost(t);
  const { nodes, edges } = await call("graph.snapshot");
  assert.deepEqual(await call("graph.query", { kind: "", status: "", freshness: "", bindingId: "" }), { nodes });
  const { nodes: attempts } = await call("graph.query", { kind: "attempt" });
  assert.equal(attempts.length, 7);
  for (const key of ["kind", "status", "freshness", "bindingId"])
    assert.deepEqual(await call("graph.query", { [key]: "none" }), { nodes: [] }, key);

  const nodeId = "attempt:R0";
  assert.deepEqual(await call("graph.node.get", { nodeId }), {
    node: nodes.find((n: { id: string }) => n.id === nodeId),
    edges: edges.filter((e: { from: string; to: string }) => e.from === nodeId || e.to === nodeId),
  });
  assert.deepEqual(await refused("graph.node.get", { nodeId: "none" }), [
    "INVALID_REQUEST",
    "Unknown graph node: none",
  ]);

  // The first of these that is there names the start.
  const names = ["nodeId", "bindingId", "digest", "attemptId"];
  const lineage = await call("graph.lineage.get", { nodeId });
  for (const [i, name] of names.entries()) {
    const later = Object.fromEntries(names.slice(i + 1).map(other => [other, "attempt:R1"]));
    assert.deepEqual(await call("graph.lineage.get", { ...later, [name]: nodeId }), lineage, name);
  }
});

test("graph.compare: the science worker converts the units, and a failure of it is not a failure of the request", async t => {
  const { call, refused } = await graphHost(t, project => seedRun(project, "MS", "ms", "script"));
  const sides = { leftId: "R0", rightId: "MS" };
  let result = () => ({ items: [{ delta: 5, ratio: 7, deltaUnit: "s", unitsCompatible: true }, {}] }) as object;
  const calls = answer(t, "call", () => result());
  const converted = await call("graph.compare", sides);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "quantity.compare");
  const { pairs } = calls[0][1] as { pairs: { unit: string }[][] };
  assert.deepEqual(
    pairs.map(pair => pair.map(a => a.unit)),
    [["s", "ms"]],
  );
  assert.deepEqual(
    [converted.primaryDelta, converted.primaryRatio, converted.primaryUnit, converted.unitsCompatible],
    [5, 7, "s", true],
  );
  assert.equal(converted.scalarDiffs[0].reason, undefined);

  result = () => {
    throw new Error("No Python");
  };
  const failed = await call("graph.compare", sides);
  assert.equal(failed.scalarDiffs[0].reason, "conversion_unavailable");
  assert.deepEqual(
    [failed.primaryDelta, failed.primaryRatio, failed.primaryUnit, failed.unitsCompatible],
    [null, null, "s", false],
  );
  assert.equal(calls.length, 2);
  assert.equal((await refused("graph.compare", { ...sides, leftId: "none" }))[0], "ATTEMPT_NOT_FOUND");
  assert.equal(calls.length, 2, "an unknown attempt is refused before the worker is asked");
});

test("science.*: what the worker gets from the params", async t => {
  const { call } = await graphHost(t);
  const oscillator = answer(t, "verifyOscillatorCas", () => ({ passed: true }));
  const identity = answer(t, "verifyIdentityCas", () => ({ passed: true }));
  await call("science.cas.verify", { mode: "oscillator", massKg: 2 });
  await call("science.cas.verify", { lhs: "x", rhs: 1, symbols: ["x", "y"], assumptions: { x: "real" } });
  await call("science.cas.verify", { lhs: 0, rhs: "x", symbols: null, assumptions: null });
  assert.deepEqual(oscillator, [[{ mode: "oscillator", massKg: 2 }]]);
  assert.deepEqual(identity, [
    [{ lhs: "x", rhs: "1", symbols: ["x", "y"], assumptions: { x: "real" } }],
    [{ lhs: "0", rhs: "x", symbols: undefined }],
  ]);
  const audit = answer(t, "auditUnits", () => ({}));
  await call("science.metrology.auditUnits", { source: "" });
  assert.deepEqual(audit, [[{ source: "" }]]);
  const units = { mode: "convert", value: 1, fromUnit: "m", toUnit: "km" };
  const law = { formula: "R", inputs: [{ name: "R", value: 1, uncertainty: 0.1 }] };
  for (const [method, name, params] of [
    ["science.units.check", "checkUnits", units],
    ["science.metrology.propagate", "propagateUncertainty", law],
    ["science.metrology.fit", "calibrationFit", { x: [1], y: [2] }],
  ] as const) {
    const calls = answer(t, name, () => ({}));
    await call(method, params);
    assert.deepEqual(calls, [[params]], method);
  }
});

test("science.oscillator.editStiffness: checks, replay and conflict, in this order", async t => {
  const { call, refused, meta, journal } = await graphHost(t, project => seedRun(project, "OSC", "s", "oscillator"));
  const method = "science.oscillator.editStiffness";
  const expectedTarget = (await call("project.evidence", { attemptId: "OSC" })).manifest.attempt.inputRevision;
  const other = (await call("project.evidence", { attemptId: "R0" })).manifest.attempt.inputRevision;
  const edit = { expectedTarget, stiffnessNm: 9 };
  const invalid = ["INVALID_REQUEST", "Positive stiffness, target digest and request ID required"];
  assert.deepEqual(await refused(method, edit), invalid, "no request ID");
  for (const bad of [{ stiffnessNm: 0 }, { stiffnessNm: "9" }, { expectedTarget: "abc" }, { expectedTarget: 1 }])
    assert.deepEqual(await refused(method, { ...edit, ...bad }, { ...meta, requestId: "bad" }), invalid);
  assert.equal((await refused(method, {}, { projectId: "closed" }))[0], "PROJECT_NOT_OPEN");
  const conflict = await refused(method, { ...edit, expectedTarget: other }, { ...meta, requestId: "conflict" });
  assert.deepEqual(conflict, ["REVIEW_CONFLICT", "Oscillator inputs changed"]);

  // The request ID may also be in the params.
  const { target } = await call(method, { ...edit, requestId: "edit" });
  const last = journal().at(-1);
  assert.equal(last?.requestId, "edit");
  assert.equal(last?.type, "TargetChanged");
  assert.deepEqual(last?.data, { target, previous: expectedTarget, stiffnessNm: 9 });
  assert.deepEqual(await call(method, edit, "edit"), { target }, "a repeat is answered although the target changed");
  assert.deepEqual(await refused(method, { ...edit, stiffnessNm: 8 }, { ...meta, requestId: "edit" }), [
    "REQUEST_ID_REUSED",
    "Different oscillator edit",
  ]);
  assert.equal(journal().at(-1)?.requestId, "edit");
});

test("science.oscillator.editStiffness: a target that is not an oscillator is refused", async t => {
  const { call, refused, meta } = await graphHost(t);
  const expectedTarget = (await call("project.evidence", { attemptId: "R0" })).manifest.attempt.inputRevision;
  assert.deepEqual(
    await refused(
      "science.oscillator.editStiffness",
      { expectedTarget, stiffnessNm: 9 },
      { ...meta, requestId: "edit" },
    ),
    ["INVALID_REQUEST", "Expected oscillator inputs"],
  );
});

test("science.oscillator.run: which inputs it takes from the params", async t => {
  const { call, refused } = await graphHost(t);
  const solve: unknown[] = [];
  t.mock.method(
    ScienceWorkerClient.prototype,
    "solveOscillator",
    async (...[input, before]: Parameters<ScienceWorkerClient["solveOscillator"]>) => {
      solve.push(input);
      before?.({ ...ENVIRONMENT, sympy: "", scipy: "", numpy: "", pint: "" });
      throw new Error("Stop here");
    },
  );
  const before = (await call("project.inspect")).target;
  const text = { massKg: "2", displacementM: "3", velocityMs: "1", toleranceM: "0.5", seedUnitError: true };
  assert.equal(
    (await refused("science.oscillator.run", { attemptId: "A1", updateTarget: false, ...text }))[1],
    "Stop here",
  );
  assert.equal((await call("project.inspect")).target, before, "updateTarget: false keeps the target");
  await refused("science.oscillator.run", { attemptId: "A2" });
  assert.notEqual((await call("project.inspect")).target, before);
  assert.deepEqual(solve, [
    { massKg: 2, stiffnessNm: 4, displacementM: 3, velocityMs: 1, toleranceM: 0.5, seedUnitError: true },
    INPUTS,
  ]);
});

test("science.verify.record: the request ID, or one from the check", async t => {
  const { call, journal } = await graphHost(t);
  const { attempt } = (await call("project.evidence", { attemptId: "R0" })).manifest;
  const check = (checkId: string) => ({
    checkId,
    targetAttempt: "R0",
    bindingId: "oscillator.period",
    name: "reference",
    engine: "custom",
    criterion: "absolute error",
    observed: 0,
    passed: true,
    blocking: true,
    sourceDigest: attempt.source,
    envDigest: attempt.environment,
  });
  await call("science.verify.record", { check: check("c1") });
  assert.equal(journal().at(-1)?.requestId, "verify/c1");
  await call("science.verify.record", { check: check("c2") }, "own");
  assert.equal(journal().at(-1)?.requestId, "own");
  assert.equal(journal().at(-1)?.type, "VerificationRecorded");
});

test("a damaged or missing object is CORRUPT_STORE, and not an attempt that does not exist", async t => {
  const { call, refused, root, journal } = await graphHost(t, project => {
    seedRun(project, "OSC", "s", "oscillator");
    seedRun(project, "CAL", "s", "calibration");
    const target = project.json(INPUTS);
    const source = project.put(Buffer.from("open"));
    project.commit({
      requestId: "OPEN/run",
      type: "RunRequested",
      data: { attempt: "OPEN", target, source, environment: project.json(ENVIRONMENT) },
    });
  });
  const solve = answer(t, "solveOscillator", () => {
    throw new Error("No solver");
  });
  const events = journal().length;
  const { inputRevision, environment } = (await call("project.evidence", { attemptId: "OSC" })).manifest.attempt;
  const file = (hash: string) => path.join(root, ".adept", "objects", "sha256", hash.slice(0, 2), hash);
  const damage: [hash: string, change: (file: string) => void, message: string][] = [
    [inputRevision, f => fs.writeFileSync(f, "changed"), "Corrupt local object " + inputRevision],
    [environment, f => fs.rmSync(f), `Unreadable local object ${environment}: ENOENT`],
  ];
  for (const [hash, change, message] of damage) {
    const bytes = fs.readFileSync(file(hash));
    change(file(hash));
    for (const method of ["project.rerunVerify", "project.evidence", "graph.evidence.get"])
      for (const attemptId of ["OSC", "CAL"])
        assert.deepEqual(await refused(method, { attemptId }), ["CORRUPT_STORE", message], `${method} ${attemptId}`);
    // Only these have no result.
    for (const attemptId of ["none", "OPEN"])
      assert.deepEqual(await refused("project.rerunVerify", { attemptId }), [
        "ATTEMPT_NOT_FOUND",
        `No committed result for attempt '${attemptId}'`,
      ]);
    fs.writeFileSync(file(hash), bytes);
  }
  assert.equal(solve.length, 0);
  assert.equal(journal().length, events);
});

test("project.rerunVerify: refusals, the request ID of the record, and calibration goes its own way", async t => {
  const { call, refused, meta, journal } = await graphHost(t, project => {
    seedRun(project, "CAL", "s", "calibration");
    seedRun(project, "OSC", "s", "oscillator");
  });
  assert.deepEqual(await refused("project.rerunVerify", {}), ["INVALID_REQUEST", "attemptId is required"]);
  assert.deepEqual(await refused("project.rerunVerify", { attemptId: "none" }), [
    "ATTEMPT_NOT_FOUND",
    "No committed result for attempt 'none'",
  ]);
  answer(t, "environment", () => ENVIRONMENT);
  const solve = answer(t, "solveOscillator", () => {
    throw new Error("No solver");
  });
  // The seeded calibration has no calibration input: its own code refuses it, and the oscillator is not asked.
  const events = journal().length;
  assert.deepEqual(await refused("project.rerunVerify", { attemptId: "CAL" }), [
    "INVALID_REQUEST",
    "Unknown dataset revision",
  ]);
  assert.equal(solve.length, 0);
  assert.equal(journal().length, events);

  const [code, message] = await refused("project.rerunVerify", { attemptId: "OSC" }, { ...meta, requestId: "rerun" });
  assert.equal(code, "REPRODUCIBILITY_FAILED");
  assert.match(message, /\(1\/1 failed\); reason: No solver$/);
  assert.deepEqual(solve, [[INPUTS]]);
  const last = journal().at(-1);
  assert.deepEqual([last?.type, last?.requestId], ["ReproducibilityVerified", "rerun"]);
  await refused("project.rerunVerify", { attemptId: "OSC" });
  assert.match(String(journal().at(-1)?.requestId), /^rerun-verify\/repro-OSC-[0-9a-f]{8}$/);

  t.mock.method(ScienceWorkerClient.prototype, "solveOscillator", () =>
    Promise.resolve({ period: 3, checks: [{ passed: true }], samples: { t: [] } }),
  );
  const record = await call("project.rerunVerify", { attemptId: "OSC" });
  assert.deepEqual([record.passed, record.environmentMatched, record.observedValue], [true, true, 3]);
  assert.equal(record.sandboxDriver, "science-worker-isolated");
});

test("graph.scope.update guards the revision and retries return the same receipt", async t => {
  const { call, refused } = await graphHost(t);
  const { sequence, nodes } = await call("graph.snapshot");
  const change = {
    action: "add",
    from: nodes[0].id,
    to: nodes[1].id,
    kind: "refines",
    scope: { parameter: "mass/kg", lower: 0, upper: 1 },
  } as const;
  const input = { requestId: "scope-update", expectedSequence: sequence, change };
  const receipt = await call("graph.scope.update", input);
  assert.deepEqual(receipt, { sequence: sequence + 1 });
  assert.deepEqual(await call("graph.scope.update", input), receipt);
  assert.equal((await refused("graph.scope.update", { ...input, requestId: "different" }))[0], "CONFIG_CONFLICT");
});
