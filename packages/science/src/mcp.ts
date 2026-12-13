import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ScienceWorkerClient } from "./worker.ts";

export function createScienceMcpServer(worker = new ScienceWorkerClient()) {
  const server = new McpServer({
    name: "adept-science",
    version: "0.0.1",
  });

  server.tool(
    "adept_cas_verify",
    "Verify a symbolic mathematical identity or harmonic oscillator ODE residual via SymPy.",
    {
      mode: z.enum(["identity", "oscillator"]).default("identity"),
      lhs: z.string().optional(),
      rhs: z.string().optional(),
      symbols: z.array(z.string()).optional(),
      massKg: z.number().positive().optional(),
      stiffnessNm: z.number().positive().optional(),
      displacementM: z.number().optional(),
      velocityMs: z.number().optional(),
    },
    async args => {
      const result =
        args.mode === "oscillator"
          ? await worker.verifyOscillatorCas(args)
          : await worker.verifyIdentityCas({
              lhs: args.lhs ?? "0",
              rhs: args.rhs ?? "0",
              symbols: args.symbols,
            });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "adept_units_check",
    "Check physical dimensional consistency and unit conversions via Pint.",
    {
      mode: z.enum(["oscillator", "convert"]).default("oscillator"),
      value: z.number().optional(),
      fromUnit: z.string().optional(),
      toUnit: z.string().optional(),
      massKg: z.number().positive().optional(),
      stiffnessNm: z.number().positive().optional(),
      massUnit: z.string().optional(),
      stiffnessUnit: z.string().optional(),
      expectedUnit: z.string().optional(),
      trajectoryUnit: z.string().optional(),
      expectedLengthUnit: z.string().optional(),
    },
    async args => {
      const result = await worker.checkUnits(args as Record<string, unknown>);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "adept_oscillator_solve",
    "Solve the undamped harmonic oscillator with SymPy CAS, Pint SI units, and SciPy ODE verification.",
    {
      massKg: z.number().positive().default(1),
      stiffnessNm: z.number().positive().default(4),
      displacementM: z.number().default(1),
      velocityMs: z.number().default(0),
      toleranceM: z.number().positive().default(1e-6),
      seedUnitError: z.boolean().default(false),
    },
    async args => {
      const result = await worker.solveOscillator(args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "adept_numeric_compare",
    "Compare two numeric scalars or arrays within absolute and relative tolerances.",
    {
      left: z.union([z.number(), z.array(z.number())]),
      right: z.union([z.number(), z.array(z.number())]),
      atol: z.number().nonnegative().default(1e-9),
      rtol: z.number().nonnegative().default(1e-7),
    },
    async args => {
      const result = await worker.numericCompare(args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "adept_metrology_propagate",
    "Propagate measurement uncertainties via JCGM 100 (GUM with correlations & Welch-Satterthwaite) and JCGM 101 (correlated Monte Carlo).",
    {
      formula: z.string().min(1),
      inputs: z.array(
        z.object({
          name: z.string().min(1),
          value: z.number(),
          uncertainty: z.number().nonnegative(),
          unit: z.string().optional(),
          type: z.enum(["A", "B"]).optional(),
          dof: z.number().positive().nullable().optional(),
          distribution: z.enum(["normal", "uniform", "triangular", "student_t"]).optional(),
        }),
      ),
      correlations: z
        .array(z.object({ left: z.string(), right: z.string(), r: z.number().min(-1).max(1) }))
        .optional(),
      outputUnit: z.string().optional(),
      coverageProbability: z.number().gt(0).lt(1).default(0.95),
      monteCarloSamples: z.number().int().min(500).max(200000).default(20000),
      seed: z.number().int().default(42),
    },
    async args => {
      const result = await worker.propagateUncertainty(args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "adept_metrology_fit",
    "Weighted nonlinear/linear calibration fit with reduced chi-squared, covariance matrix, residuals, and SVG plot.",
    {
      x: z.array(z.number()).min(3),
      y: z.array(z.number()).min(3),
      sigmaY: z.array(z.number().positive()).optional(),
      model: z.enum(["linear", "quadratic", "power", "exponential"]).default("linear"),
    },
    async args => {
      const result = await worker.calibrationFit(args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "adept_metrology_audit_units",
    "Static AST dimensional audit of Python scientific source code, distinguishing hard errors from warnings.",
    {
      source: z.string(),
    },
    async args => {
      const result = await worker.auditUnits(args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  return server;
}

const isDirectEntry =
  process.argv[1] &&
  (process.argv[1].endsWith("mcp.ts") || process.argv[1].endsWith("science-mcp.mjs"));

if (isDirectEntry) {
  const server = createScienceMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
