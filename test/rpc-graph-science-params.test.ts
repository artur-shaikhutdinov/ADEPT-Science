// @story US-030, US-061, US-084
// The params of `graph.*`, `science.*`, `project.evidence` and `project.rerunVerify` (R3, #63): what the window, the CLI and
// the tests send, and odd input. A row is one request and its outcome, "ok" or the failure code. Where a method calculates,
// the row says what the science worker gets instead: the test answers for it, so no Python is needed.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { ServiceError } from "../packages/contracts/src/index.ts";
import { ScienceWorkerClient } from "../packages/science/src/index.ts";
import { rpcHost, seedResults, type Row } from "./rpc-fixture.ts";

/** A host with results R0 to R6. `rows` adds the project to requests that do not name one themselves. */
async function fixture(t: TestContext) {
  const host = await rpcHost(t, seedResults);
  const meta = { projectId: host.projectId };
  const rows = (method: string, list: [label: string, params: unknown, outcome: string][]) =>
    host.check(
      method,
      list.map(([label, params, outcome]): Row => [label, params, meta, outcome]),
    );
  const [ref] = (await host.send("graph.artifacts.list", {}, meta)).items;
  return { ...host, meta, rows, ref };
}

/** What a client may send to a method that only takes the project. */
const onlyProject: [string, unknown, string][] = [
  ["empty params (web, CLI)", {}, "ok"],
  ["no params", undefined, "ok"],
  ["null params", null, "ok"],
  ["unknown fields", { later: 1, requestId: 5 }, "ok"],
  ["params that are not an object", "x", "INVALID_REQUEST"],
];

test("graph.artifact*: which artifact, and which page or part of it", async t => {
  const { rows, ref, send, meta } = await fixture(t);
  const { attemptId, artifactId, digest } = ref;
  const key = { attemptId, artifactId, digest };
  for (const method of ["graph.artifact.lineage", "graph.artifact.describe"]) {
    await rows(method, [
      ["the entry of the list (web, CLI)", ref, "ok"],
      ["only the key", key, "ok"],
      ["unknown fields", { ...key, later: 1 }, "ok"],
      ["another digest", { ...key, digest: "0".repeat(64) }, "ARTIFACT_NOT_FOUND"],
      ["empty attempt", { ...key, attemptId: "" }, "ARTIFACT_NOT_FOUND"],
      ["no attempt", { ...key, attemptId: undefined }, "INVALID_REQUEST"],
      ["an attempt in a list", { ...key, attemptId: [attemptId] }, "INVALID_REQUEST"],
      ["no artifact", { ...key, artifactId: undefined }, "INVALID_REQUEST"],
      ["null digest", { ...key, digest: null }, "INVALID_REQUEST"],
      ["params that are not an object", "x", "INVALID_REQUEST"],
    ]);
  }

  await rows("graph.artifact.get", [
    [
      "web",
      {
        attemptId,
        artifactId,
        part: "content",
        expectedDigest: digest,
        offset: 0,
        length: undefined,
        encoding: "base64",
      },
      "ok",
    ],
    ["web, a check of the digest", { attemptId, artifactId, expectedDigest: digest, encoding: "base64" }, "ok"],
    ["CLI", { attemptId, artifactId }, "ok"],
    ["CLI, all options", { attemptId, artifactId, offset: 0, length: 6, encoding: "base64", part: "content" }, "ok"],
    ["CLI, an option of an export", { attemptId, artifactId, mode: "draft" }, "ok"],
    ["null options", { attemptId, artifactId, part: null, offset: null, encoding: null }, "ok"],
    ["null length", { attemptId, artifactId, length: null }, "INVALID_REQUEST"],
    ["an unknown attempt", { attemptId: "none", artifactId }, "ATTEMPT_NOT_FOUND"],
    ["CLI, no attempt", {}, "INVALID_REQUEST"],
    ["an attempt in a list", { attemptId: [attemptId], artifactId }, "INVALID_REQUEST"],
    ["CLI, no artifact", { attemptId }, "INVALID_REQUEST"],
    ["an artifact that is not a text", { attemptId, artifactId: 5 }, "INVALID_REQUEST"],
    ["another digest", { attemptId, artifactId, expectedDigest: "x" }, "ARTIFACT_NOT_FOUND"],
    // Not the same as left out: the client wanted a check and had nothing to compare with.
    ["null digest", { attemptId, artifactId, expectedDigest: null }, "INVALID_REQUEST"],
    ["CLI, an unknown part", { attemptId, artifactId, part: "x" }, "ARTIFACT_NOT_FOUND"],
    ["a part that is not a text", { attemptId, artifactId, part: 5 }, "INVALID_REQUEST"],
    ["CLI, an unknown encoding", { attemptId, artifactId, encoding: "latin1" }, "INVALID_REQUEST"],
    ["an offset as text", { attemptId, artifactId, offset: "0" }, "INVALID_REQUEST"],
    ["a length as text", { attemptId, artifactId, length: "5" }, "INVALID_REQUEST"],
    ["half a byte", { attemptId, artifactId, offset: 0.5 }, "INVALID_REQUEST"],
    ["a length outside", { attemptId, artifactId, length: 7 }, "INVALID_REQUEST"],
    ["a length over the limit", { attemptId, artifactId, length: 9e9 }, "RESOURCE_LIMIT_EXCEEDED"],
  ]);

  /** The first attempt of the page and the total, or the failure code. */
  const page = (params: unknown) =>
    send("graph.artifacts.list", params, meta).then(
      ({ items, total }) => [items[0]?.attemptId, total],
      (err: ServiceError) => err.failure.code,
    );
  for (const [params, expected] of [
    [{ offset: 0 }, ["R0", 7]],
    [{ attemptId: "R2" }, ["R2", 1]],
    [{ attemptId: "R2", offset: 1 }, [undefined, 1]],
    [undefined, ["R0", 7]],
    [null, ["R0", 7]],
    [{ attemptId: null, offset: null, later: 1 }, ["R0", 7]],
    [{ attemptId: "" }, ["R0", 7]],
    [{ attemptId: "none" }, [undefined, 0]],
    // `adept data PROJECT graph.artifacts.list JSON` sends whatever the user types.
    [{ offset: "5" }, ["R5", 7]],
    [{ offset: 1.5 }, ["R1", 7]],
    [{ offset: -1 }, ["R0", 7]],
    [{ offset: 1e300 }, [undefined, 7]],
    [{ offset: "abc" }, "INVALID_REQUEST"],
    [{ offset: "" }, "INVALID_REQUEST"],
    [{ offset: true }, "INVALID_REQUEST"],
    [{ offset: [5] }, "INVALID_REQUEST"],
    [{ attemptId: 5 }, "INVALID_REQUEST"],
    [{ attemptId: ["R2"] }, "INVALID_REQUEST"],
    ["x", "INVALID_REQUEST"],
  ] as [unknown, unknown][]) {
    assert.deepEqual(await page(params), expected, JSON.stringify(params));
  }
});

test("project.evidence and graph.evidence.get: attemptId or resultId", async t => {
  const { rows } = await fixture(t);
  for (const method of ["project.evidence", "graph.evidence.get"]) {
    await rows(method, [
      ["web, CLI", { attemptId: "R0" }, "ok"],
      ["resultId", { resultId: "R0" }, "ok"],
      ["both", { attemptId: "R0", resultId: 5 }, "ok"],
      ["null attemptId", { attemptId: null, resultId: "R0" }, "ok"],
      ["empty attemptId", { attemptId: "", resultId: "R0" }, "ok"],
      ["unknown fields", { attemptId: "R0", later: 1 }, "ok"],
      ["an unknown attempt", { attemptId: "none" }, "ATTEMPT_NOT_FOUND"],
      ["neither", {}, "INVALID_REQUEST"],
      ["empty", { attemptId: "" }, "INVALID_REQUEST"],
      ["an attempt in a list", { attemptId: ["R0"] }, "INVALID_REQUEST"],
      ["a number", { attemptId: 5 }, "ATTEMPT_NOT_FOUND"],
      ["params that are not an object", "x", "INVALID_REQUEST"],
    ]);
  }
});

test("graph.impact: refuses unknown fields", async t => {
  const { check, projectId, meta, root } = await fixture(t);
  const nodeId = "attempt:R0";
  await check("graph.impact", [
    ["CLI", { nodeId }, meta, "ok"],
    ["CLI, adept data", { nodeId }, { ...meta, requestId: "r" }, "ok"],
    ["an odd request ID in meta", { nodeId }, { ...meta, requestId: { q: 1 } }, "ok"],
    ["the root of the project", { nodeId }, { projectId: root }, "ok"],
    ["the project in params", { projectId, nodeId }, undefined, "ok"],
    ["a request ID in params", { nodeId, requestId: "r" }, meta, "ok"],
    ["an unknown field", { nodeId, more: 1 }, meta, "INVALID_REQUEST"],
    ["an unknown node", { nodeId: "none" }, meta, "INVALID_REQUEST"],
    ["no node", {}, meta, "INVALID_REQUEST"],
    ["an empty node", { nodeId: "" }, meta, "INVALID_REQUEST"],
    ["a node that is not a text", { nodeId: [nodeId] }, meta, "INVALID_REQUEST"],
    ["a long node", { nodeId: "x".repeat(1025) }, meta, "INVALID_REQUEST"],
    ["params that are not an object", "x", meta, "INVALID_REQUEST"],
    ["a closed project", { nodeId }, { projectId: "closed" }, "PROJECT_NOT_OPEN"],
    ["a closed project and no node", {}, { projectId: "closed" }, "PROJECT_NOT_OPEN"],
    ["a closed project and an unknown field", { nodeId, more: 1 }, { projectId: "closed" }, "PROJECT_NOT_OPEN"],
  ]);
});

test("graph.snapshot, graph.query, graph.node.get, graph.lineage.get, graph.compare", async t => {
  const { rows, ref } = await fixture(t);
  // graph.compare also answers when the units cannot be converted.
  t.mock.method(ScienceWorkerClient.prototype, "call", () => Promise.reject(new Error("No Python")));
  const nodeId = "attempt:R0";
  await rows("graph.snapshot", onlyProject);
  await rows("graph.query", [
    ...onlyProject,
    ["all filters", { kind: "attempt", freshness: "current", status: "complete", bindingId: "x" }, "ok"],
    ["no filter", { kind: "", freshness: null }, "ok"],
    ["an unknown kind", { kind: "none" }, "ok"],
    ["a kind that is not a text", { kind: 5 }, "INVALID_REQUEST"],
    ["a kind in a list", { kind: ["attempt"] }, "INVALID_REQUEST"],
    ["a number that counts as left out", { freshness: 0 }, "INVALID_REQUEST"],
    ["a status that is not a text", { status: ["complete"] }, "INVALID_REQUEST"],
    ["a binding that is not a text", { bindingId: 5 }, "INVALID_REQUEST"],
  ]);
  await rows("graph.node.get", [
    ["a node", { nodeId }, "ok"],
    ["an unknown node", { nodeId: "none" }, "INVALID_REQUEST"],
    ["no node", {}, "INVALID_REQUEST"],
    ["a node in a list", { nodeId: [nodeId] }, "INVALID_REQUEST"],
  ]);
  await rows("graph.lineage.get", [
    ["CLI", { nodeId: "R0" }, "ok"],
    ["CLI, a binding", { nodeId: "oscillator.period" }, "ok"],
    ["bindingId", { bindingId: "oscillator.period" }, "ok"],
    ["attemptId", { attemptId: "R0" }, "ok"],
    ["a digest that seven results share", { digest: ref.digest }, "INVALID_REQUEST"],
    ["an empty nodeId and another", { nodeId: "", attemptId: "R0" }, "ok"],
    ["the first counts", { nodeId: "R0", bindingId: 5 }, "ok"],
    ["an unknown node", { nodeId: "none" }, "ATTEMPT_NOT_FOUND"],
    ["no start", {}, "INVALID_REQUEST"],
    ["a start in a list", { nodeId: ["R0"] }, "INVALID_REQUEST"],
  ]);
  await rows("graph.compare", [
    ["web, CLI", { leftId: "R0", rightId: "R1" }, "ok"],
    ["an unknown attempt", { leftId: "R0", rightId: "none" }, "ATTEMPT_NOT_FOUND"],
    ["one side", { leftId: "R0" }, "INVALID_REQUEST"],
    ["a side in a list", { leftId: ["R0"], rightId: "R1" }, "INVALID_REQUEST"],
  ]);
});

/** Sends each request; the outcome is what the worker gets from it, or the failure code. */
async function calculates(
  t: TestContext,
  worker: Partial<Record<keyof ScienceWorkerClient, string>>,
  rows: [method: string, params: unknown, expected: unknown][],
) {
  const { outcome, meta } = await fixture(t);
  const calls: [string, unknown][] = [];
  for (const [name, short] of Object.entries(worker))
    t.mock.method(ScienceWorkerClient.prototype, name as "call", async (params: unknown) => {
      // As Python gets it: JSON has no undefined and no NaN.
      calls.push([short, JSON.parse(JSON.stringify(params ?? null))]);
      return {};
    });
  for (const [method, params, expected] of rows) {
    calls.length = 0;
    const code = await outcome(method, params, meta);
    const label = `${method} ${JSON.stringify(params)}`;
    if (typeof expected === "string") assert.deepEqual([code, calls], [expected, []], label);
    else assert.deepEqual([code, calls], ["ok", [expected]], label);
  }
}

test("science.cas.verify: an oscillator, or two sides of an identity", async t => {
  const method = "science.cas.verify";
  const identity = (more: object, expected: object | string) =>
    [
      method,
      { lhs: "x", rhs: "y", ...more },
      typeof expected === "string" ? expected : ["identity", { lhs: "x", rhs: "y", ...expected }],
    ] as [string, unknown, unknown];
  const web = { mode: "oscillator", massKg: 1, stiffnessNm: 9 };
  const oscillator = (more: object, expected: object | string = more) =>
    [
      method,
      { mode: "oscillator", ...more },
      typeof expected === "string" ? expected : ["oscillator", { mode: "oscillator", ...expected }],
    ] as [string, unknown, unknown];
  await calculates(t, { verifyOscillatorCas: "oscillator", verifyIdentityCas: "identity" }, [
    [method, web, ["oscillator", web]],
    oscillator({}),
    oscillator({ massKg: 1.5, stiffnessNm: 2, displacementM: -1, velocityMs: 3 }),
    oscillator({ massKg: "2", stiffnessNm: " 1e1 " }, { massKg: 2, stiffnessNm: 10 }),
    oscillator({ massKg: "1_000" }, "INVALID_REQUEST"),
    oscillator({ massKg: "abc" }, "INVALID_REQUEST"),
    oscillator({ stiffnessNm: "nan" }, "INVALID_REQUEST"),
    oscillator({ displacementM: "" }, "INVALID_REQUEST"),
    oscillator({ stiffnessNm: null }, "INVALID_REQUEST"),
    oscillator({ velocityMs: true }, "INVALID_REQUEST"),
    oscillator({ massKg: [2] }, "INVALID_REQUEST"),
    identity({}, {}),
    identity({ mode: "identity" }, {}),
    identity({ mode: "identity", later: 1 }, "INVALID_REQUEST"),
    oscillator({ massKG: 2 }, "INVALID_REQUEST"),
    oscillator({ massKg: 0 }, "INVALID_REQUEST"),
    oscillator({ stiffnessNm: "-4" }, "INVALID_REQUEST"),
    // The worker has an answer for these: it only looks at the quotient.
    oscillator({ massKg: -1, stiffnessNm: -4 }, "INVALID_REQUEST"),
    identity({ mode: null, symbols: null, assumptions: null }, {}),
    identity({ massKg: 1 }, "INVALID_REQUEST"),
    oscillator({ lhs: "x", rhs: "y" }, "INVALID_REQUEST"),
    oscillator({ massKg: 2, symbols: null, assumptions: null }),
    identity({ rhs: 1 }, { rhs: "1" }),
    identity({ rhs: 0 }, { rhs: "0" }),
    identity(
      { symbols: ["x", "y"], assumptions: { x: "positive" } },
      { symbols: ["x", "y"], assumptions: { x: "positive" } },
    ),
    identity({ rhs: undefined }, "INVALID_REQUEST"),
    identity({ lhs: undefined, left: "x" }, "INVALID_REQUEST"),
    identity({ rhs: "" }, "INVALID_REQUEST"),
    identity({ rhs: " " }, "INVALID_REQUEST"),
    identity({ rhs: null }, "INVALID_REQUEST"),
    identity({ rhs: false }, "INVALID_REQUEST"),
    identity({ lhs: ["x"] }, "INVALID_REQUEST"),
    identity({ symbols: "x" }, "INVALID_REQUEST"),
    identity({ symbols: ["x", 2] }, "INVALID_REQUEST"),
    identity({ assumptions: "positive" }, "INVALID_REQUEST"),
    identity({ assumptions: ["positive"] }, "INVALID_REQUEST"),
    identity({ assumptions: { x: "even" } }, "INVALID_REQUEST"),
    [method, { mode: "oscilator", massKg: 2 }, "INVALID_REQUEST"],
    [method, {}, "INVALID_REQUEST"],
    [method, undefined, "INVALID_REQUEST"],
    [method, "x", "INVALID_REQUEST"],
  ]);
});

test("science.units.check and science.metrology.*: what the worker gets", async t => {
  const units = (params: unknown, expected: unknown = ["units", params]) =>
    ["science.units.check", params, expected] as [string, unknown, unknown];
  const audit = (params: unknown, expected: unknown) =>
    ["science.metrology.auditUnits", params, expected] as [string, unknown, unknown];
  const convert = { mode: "convert", value: 5, fromUnit: "m", toUnit: "km" };
  const names = {
    massUnit: "gram",
    stiffnessUnit: "newton / meter",
    expectedUnit: "second",
    trajectoryUnit: "millimeter",
    expectedLengthUnit: "meter",
  };
  const input = { name: "R", value: 100, uncertainty: 1 };
  const all = { ...input, unit: "ohm", type: "A", dof: 9, distribution: "student_t" };
  const law = { formula: "R", inputs: [input] };
  const propagate = (more: object, expected: object | string = more) =>
    [
      "science.metrology.propagate",
      { ...law, ...more },
      typeof expected === "string" ? expected : ["propagate", { ...law, ...expected }],
    ] as [string, unknown, unknown];
  const data = { x: [1, 2, 3], y: [2, 4, 6] };
  const fit = (more: object, expected: object | string = more) =>
    [
      "science.metrology.fit",
      { ...data, ...more },
      typeof expected === "string" ? expected : ["fit", { ...data, ...expected }],
    ] as [string, unknown, unknown];
  await calculates(
    t,
    { checkUnits: "units", propagateUncertainty: "propagate", calibrationFit: "fit", auditUnits: "audit" },
    [
      // Web.
      units({ massKg: 1, stiffnessNm: 9 }),
      // Older windows sent it. The worker has never known it.
      units({ massKg: 1, stiffnessNm: 9, seedUnitError: false }, "INVALID_REQUEST"),
      units({ massKG: 1 }, "INVALID_REQUEST"),
      units({ massKg: 0 }, "INVALID_REQUEST"),
      units({ stiffnessNm: 0 }, "INVALID_REQUEST"),
      units({ massKg: -1, stiffnessNm: -4 }, "INVALID_REQUEST"),
      units({ massKg: 1, stiffnessNm: 9, trajectoryUnit: "meter" }),
      units({ mode: "oscillator", ...names }),
      units(convert),
      units({ ...convert, value: "5" }, ["units", convert]),
      units({}),
      units(undefined, ["units", {}]),
      units({ mode: null }),
      units({ mode: "Convert", value: 5, fromUnit: "m", toUnit: "s" }, "INVALID_REQUEST"),
      units({ massKg: null }, "INVALID_REQUEST"),
      units({ massKg: "abc" }, "INVALID_REQUEST"),
      units({ ...convert, value: undefined }, "INVALID_REQUEST"),
      units({ ...convert, fromUnit: "", toUnit: "" }, "INVALID_REQUEST"),
      units({ ...convert, toUnit: " " }, "INVALID_REQUEST"),
      units({ ...convert, mode: undefined }, "INVALID_REQUEST"),
      units({ ...convert, massKg: 1 }, "INVALID_REQUEST"),
      units({ trajectoryUnit: 5 }, "INVALID_REQUEST"),
      units({ massUnit: null }, "INVALID_REQUEST"),
      units("x", "INVALID_REQUEST"),

      audit({ source: "t_s = 1" }, ["audit", { source: "t_s = 1" }]),
      audit({ source: "" }, ["audit", { source: "" }]),
      audit({ source: "", later: 1 }, "INVALID_REQUEST"),
      audit({}, "INVALID_REQUEST"),
      audit(undefined, "INVALID_REQUEST"),
      audit({ source: null }, "INVALID_REQUEST"),
      audit({ source: 5 }, "INVALID_REQUEST"),
      audit({ source: ["a"] }, "INVALID_REQUEST"),

      propagate({}),
      propagate({
        inputs: [all, { ...all, name: "S", dof: null, distribution: "uniform", unit: null }],
        correlations: [{ left: "R", right: "S", r: 0.5 }],
        outputUnit: "ohm",
        coverageProbability: 0.95,
        monteCarloSamples: 500,
        seed: 7,
      }),
      propagate({
        correlationMatrix: [[1]],
        correlations: null,
        outputUnit: null,
      }),
      propagate({ inputs: [{ ...input, value: "100", uncertainty: "1" }], seed: "7" }, { inputs: [input], seed: 7 }),
      propagate(
        { inputs: [{ ...input, type: "b", distribution: "Normal" }] },
        { inputs: [{ ...input, type: "B", distribution: "normal" }] },
      ),
      propagate({ formula: null }, "INVALID_REQUEST"),
      propagate({ inputs: [] }, "INVALID_REQUEST"),
      propagate({ inputs: [{ ...input, value: null }] }, "INVALID_REQUEST"),
      propagate({ inputs: [{ ...input, distribution: "gauss" }] }, "INVALID_REQUEST"),
      propagate({ inputs: [{ ...input, distribution: "student_t" }] }, "INVALID_REQUEST"),
      propagate({ inputs: [{ ...input, distribution: "student_t", dof: 2 }] }, "INVALID_REQUEST"),
      propagate({ monteCarloSamples: 10 }, "INVALID_REQUEST"),
      propagate({ monteCarloSamples: 1e6 }, "INVALID_REQUEST"),
      propagate({ seed: 7.5 }, "INVALID_REQUEST"),
      propagate({ outputUnits: "ohm" }, "INVALID_REQUEST"),
      propagate({ inputs: [{ ...input, units: "ohm" }] }, "INVALID_REQUEST"),
      propagate({ correlations: [{ left: "R", right: "S", r: 0, rho: 1 }] }, "INVALID_REQUEST"),
      propagate({ correlationMatrix: [["x"]] }, "INVALID_REQUEST"),

      fit({}),
      fit({ sigmaY: [1, 1, 1], model: "quadratic" }),
      // The worker has never read the labels and units, and no client sends them.
      ...["xLabel", "yLabel", "xUnit", "yUnit"].map(name => fit({ [name]: "I" }, "INVALID_REQUEST")),
      fit({ sigmaY: null }),
      fit({ x: ["1", "2", "3"], model: "Linear" }, { model: "linear" }),
      fit({ x: [1, null, 3] }, "INVALID_REQUEST"),
      fit({ x: [1, true, 3] }, "INVALID_REQUEST"),
      fit({ x: 5 }, "INVALID_REQUEST"),
      fit({ sigmaY: [1, null, 1] }, "INVALID_REQUEST"),
      fit({ model: "cubic" }, "INVALID_REQUEST"),
      fit({ model: null }, "INVALID_REQUEST"),
    ],
  );
});

test("science.*: any request may have a project and a request ID, in the params or in meta", async t => {
  const { send, meta, projectId, outcome } = await fixture(t);
  const calls: unknown[] = [];
  t.mock.method(ScienceWorkerClient.prototype, "call", async (_action: string, params?: unknown) => {
    calls.push(JSON.parse(JSON.stringify(params ?? null)));
    return {};
  });
  const target = (await send("project.inspect", {}, meta)).target;
  const input = { name: "R", value: 100, uncertainty: 1 };
  for (const [method, params] of [
    ["science.env", {}],
    ["science.cas.verify", { mode: "oscillator", massKg: 2 }],
    ["science.cas.verify", { lhs: "x", rhs: "x" }],
    ["science.units.check", { massKg: 2 }],
    ["science.metrology.propagate", { formula: "R", inputs: [input] }],
    ["science.metrology.fit", { x: [1], y: [2] }],
    ["science.metrology.auditUnits", { source: "" }],
  ] as [string, object][]) {
    const answers: unknown[] = [];
    for (const [more, inMeta] of [
      [{}, undefined],
      // The CLI with `adept data`.
      [{}, { ...meta, requestId: "q" }],
      [{ projectId, requestId: "q" }, undefined],
      [
        { projectId: 5, requestId: {} },
        { projectId: "closed", requestId: 5 },
      ],
    ] as [object, object | undefined][]) {
      calls.length = 0;
      assert.equal(
        await outcome(method, { ...params, ...more }, inMeta),
        "ok",
        method + JSON.stringify([more, inMeta]),
      );
      answers.push(calls[0]);
    }
    assert.deepEqual(answers.slice(1), Array(3).fill(answers[0]), `${method}: the worker gets neither`);
  }
  // These need the project. Each request is refused only because of what it asks for.
  for (const [method, params, code] of [
    ["science.oscillator.run", { attemptId: "R0" }, "ok"],
    ["science.oscillator.editStiffness", { expectedTarget: "0".repeat(64), stiffnessNm: 9 }, "REVIEW_CONFLICT"],
    ["project.rerunVerify", { attemptId: "none" }, "ATTEMPT_NOT_FOUND"],
    [
      "science.verify.record",
      {
        check: {
          checkId: "c",
          targetAttempt: "none",
          name: "n",
          engine: "custom",
          criterion: "c",
          observed: 0,
          passed: true,
          sourceDigest: target,
          envDigest: target,
        },
      },
      "ATTEMPT_NOT_FOUND",
    ],
  ] as [string, object, string][]) {
    assert.equal(await outcome(method, params, { ...meta, requestId: "q" }), code, method);
    assert.equal(await outcome(method, { ...params, projectId, requestId: "q" }), code, method);
  }
});

test("science.oscillator.run: what the solver gets, and what is left in the journal", async t => {
  const { outcome, meta, journal } = await fixture(t);
  const inputs = { massKg: 1, stiffnessNm: 4, displacementM: 1, velocityMs: 0, toleranceM: 1e-6, seedUnitError: false };
  const solved: unknown[] = [];
  t.mock.method(
    ScienceWorkerClient.prototype,
    "solveOscillator",
    async (...[input, before]: Parameters<ScienceWorkerClient["solveOscillator"]>) => {
      solved.push(JSON.parse(JSON.stringify(input)));
      before?.({ python: "", sympy: "", scipy: "", numpy: "", pint: "" });
      throw new Error("Stop here");
    },
  );
  /** The changed inputs of the solver and whether the run moved the target of the project, or the failure code. */
  const TARGET = "moves the target";
  let n = 0;
  for (const [params, expected, moves = TARGET] of [
    // Web.
    [{ attemptId: "W2", stiffnessNm: 9, updateTarget: false }, { stiffnessNm: 9 }, ""],
    [{}, {}],
    [
      { massKg: 2, stiffnessNm: 3, displacementM: 4, velocityMs: 5, toleranceM: 0.1, seedUnitError: true },
      { massKg: 2, stiffnessNm: 3, displacementM: 4, velocityMs: 5, toleranceM: 0.1, seedUnitError: true },
    ],
    // `adept science-oscillator PROJECT JSON` sends whatever the user types: a number may be a text.
    [
      { massKg: "2", stiffnessNm: " 3 ", displacementM: "-4", velocityMs: "5e-1", toleranceM: "0.1" },
      { massKg: 2, stiffnessNm: 3, displacementM: -4, velocityMs: 0.5, toleranceM: 0.1 },
    ],
    [{ attemptId: 17 }, {}],
    [{ bindingId: "", seedUnitError: null, updateTarget: null }, {}],
    [{ massKG: 2 }, "INVALID_REQUEST"],
    [{ massKg: 2, later: 1 }, "INVALID_REQUEST"],
    ...["massKg", "stiffnessNm", "toleranceM"].flatMap(name =>
      [0, -1, "-0"].map((value): [object, string] => [{ [name]: value }, "INVALID_REQUEST"]),
    ),
    [{ massKg: -1, stiffnessNm: -4 }, "INVALID_REQUEST"],
    [{ massKg: "0x10" }, { massKg: 16 }],
    // JSON writes NaN as null.
    [{ massKg: null }, "INVALID_REQUEST"],
    [{ stiffnessNm: null }, "INVALID_REQUEST"],
    [{ displacementM: null }, "INVALID_REQUEST"],
    [{ velocityMs: "" }, "INVALID_REQUEST"],
    [{ toleranceM: " " }, "INVALID_REQUEST"],
    [{ massKg: "2 kg" }, "INVALID_REQUEST"],
    [{ stiffnessNm: "Infinity" }, "INVALID_REQUEST"],
    [{ massKg: true }, "INVALID_REQUEST"],
    [{ stiffnessNm: [9] }, "INVALID_REQUEST"],
    [{ velocityMs: {} }, "INVALID_REQUEST"],
    [{ seedUnitError: "false" }, "INVALID_REQUEST"],
    [{ seedUnitError: 1 }, "INVALID_REQUEST"],
    [{ updateTarget: "false" }, "INVALID_REQUEST"],
    [{ updateTarget: 0 }, "INVALID_REQUEST"],
    [{ bindingId: ["other"] }, "INVALID_REQUEST"],
    [{ attemptId: undefined }, "INVALID_REQUEST"],
    [{ attemptId: " " }, "INVALID_REQUEST"],
    [{ attemptId: ["L1"] }, "INVALID_REQUEST"],
  ] as [Record<string, unknown>, object | string, string?][]) {
    const label = JSON.stringify(params);
    solved.length = 0;
    const events = journal().length;
    const code = await outcome("science.oscillator.run", { attemptId: `N${n++}`, ...params }, meta);
    const types = journal()
      .slice(events)
      .map(e => e.type);
    if (typeof expected === "string") {
      assert.deepEqual([code, solved, types], [expected, [], []], label);
      continue;
    }
    assert.deepEqual([code, solved], ["SERVICE_ERROR", [{ ...inputs, ...expected }]], label);
    assert.equal(types.at(-1), "RunRequested", label);
    assert.equal(types.length === 2 ? TARGET : "", moves, label);
  }
  assert.equal(await outcome("science.oscillator.run", { attemptId: "R0" }, meta), "ok", "a result is not run again");
  const events = journal();
  const odd = { attemptId: "R0", massKg: 0, stiffnessNm: -4, toleranceM: 0 };
  assert.equal(await outcome("science.oscillator.run", odd, meta), "ok", "whatever the numbers are");
  assert.deepEqual(journal(), events);
});

test("science.env, science.verify.record and project.rerunVerify", async t => {
  const { rows, check, meta, journal, send } = await fixture(t);
  t.mock.method(ScienceWorkerClient.prototype, "environment", async () => ({ python: "test" }));
  await check("science.env", [
    ["no params", undefined, undefined, "ok"],
    ["null params", null, undefined, "ok"],
    ["a project and a request ID", { projectId: 5, requestId: {} }, undefined, "ok"],
    ["unknown fields", { later: 1 }, undefined, "INVALID_REQUEST"],
    ["params that are not an object", "x", undefined, "INVALID_REQUEST"],
  ]);

  const { attempt } = (await send("project.evidence", { attemptId: "R0" }, meta)).manifest;
  const valid = {
    checkId: "c1",
    targetAttempt: "R0",
    name: " reference ",
    engine: "custom",
    criterion: "absolute error",
    observed: 0,
    passed: true,
    sourceDigest: attempt.source,
    envDigest: attempt.environment,
  };
  const asSent = { ...valid, later: { x: 1 } };
  await check("science.verify.record", [
    ["a check", { check: asSent }, meta, "ok"],
    ["the same again", { check: asSent }, meta, "ok"],
    ["another check with its ID", { check: { ...asSent, observed: 1 } }, meta, "REQUEST_ID_REUSED"],
    ["an empty request ID", { check: { ...valid, checkId: "c2" }, requestId: "" }, meta, "ok"],
    ["an unknown attempt", { check: { ...valid, checkId: "c3", targetAttempt: "none" } }, meta, "ATTEMPT_NOT_FOUND"],
    ["no check", {}, meta, "INVALID_REQUEST"],
    ["an unknown field beside the check", { check: valid, later: 1 }, meta, "INVALID_REQUEST"],
    ["a check that is a text", { check: "x" }, meta, "INVALID_REQUEST"],
    ["an incomplete check", { check: { checkId: "c4" } }, meta, "INVALID_REQUEST"],
    [
      "a request ID that is not a text",
      { check: { ...valid, checkId: "c5" } },
      { ...meta, requestId: 5 },
      "INVALID_REQUEST",
    ],
  ]);
  // The journal keeps the check as it came, untrimmed and with fields that this version does not know: its fingerprint
  // decides whether a repeated request is the same.
  const recorded = journal().filter(e => e.type === "VerificationRecorded");
  assert.deepEqual(
    recorded.map(e => [e.requestId, e.data.check]),
    [
      ["verify/c1", asSent],
      ["verify/c2", { ...valid, checkId: "c2" }],
    ],
  );

  const runs = t.mock.method(ScienceWorkerClient.prototype, "solveOscillator", () => Promise.reject(new Error("No")));
  await rows("project.rerunVerify", [
    ["an unknown attempt", { attemptId: "none" }, "ATTEMPT_NOT_FOUND"],
    ["no attempt", {}, "INVALID_REQUEST"],
    ["empty", { attemptId: "" }, "INVALID_REQUEST"],
    ["a number", { attemptId: 5 }, "ATTEMPT_NOT_FOUND"],
    ["params that are not an object", "x", "INVALID_REQUEST"],
  ]);
  assert.equal(runs.mock.callCount(), 0);
});
