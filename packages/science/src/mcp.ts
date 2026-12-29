import { sessionGuard } from "./mcp-guard.ts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ScienceWorkerClient } from "./worker.ts";

/**
 * Refuses a call without a field that its mode needs, or with one that only another mode uses: the tool would answer
 * `passed: true` about something that the agent did not ask.
 */
function checkMode<M extends string>(modes: Record<M, { needs: string[]; takes: string[] }>) {
  return ({ mode, ...args }: { mode: M } & Record<string, unknown>, ctx: z.RefinementCtx) => {
    const { needs, takes } = modes[mode];
    const refuse = (what: string) => ctx.addIssue({ code: "custom", message: `${what} with the mode "${mode}"` });
    for (const name of needs) {
      const value = args[name];
      if (value === undefined || (typeof value === "string" && !value.trim())) refuse(`${name} is required`);
    }
    for (const [name, value] of Object.entries(args)) {
      if (value !== undefined && !needs.includes(name) && !takes.includes(name)) refuse(`${name} is not used`);
    }
  };
}

const OSCILLATOR = "For the mode oscillator only";
const massKg = z.number().positive().optional().describe(`${OSCILLATOR}. 1 if left out`);
const stiffnessNm = z.number().positive().optional().describe(`${OSCILLATOR}. 4 if left out`);

/** An empty list is refused: with two of them the tool would answer `passed: true` about nothing. */
const comparedNumbers = z.union([z.number(), z.array(z.number()).min(1, { error: "At least one number is required" })]);

// Every schema is strict: a misspelled field would be dropped, and the tool would calculate with a default.
export function createScienceMcpServer(worker = new ScienceWorkerClient(), authorize?: () => Promise<void>) {
  const server = new McpServer({
    name: "adept-science",
    version: "0.0.1",
  });

  server.registerTool(
    "adept_cas_verify",
    {
      description: "Verify a symbolic mathematical identity or harmonic oscillator ODE residual via SymPy.",
      inputSchema: z
        .strictObject({
          mode: z.enum(["identity", "oscillator"]).default("identity"),
          lhs: z.string().optional().describe("Left side. Required for the mode identity"),
          rhs: z.string().optional().describe("Right side. Required for the mode identity"),
          symbols: z.array(z.string()).optional().describe("The symbols of both sides. For the mode identity only"),
          massKg,
          stiffnessNm,
          displacementM: z.number().optional().describe(`${OSCILLATOR}. 1 if left out`),
          velocityMs: z.number().optional().describe(`${OSCILLATOR}. 0 if left out`),
        })
        .superRefine(
          checkMode({
            identity: { needs: ["lhs", "rhs"], takes: ["symbols"] },
            oscillator: { needs: [], takes: ["massKg", "stiffnessNm", "displacementM", "velocityMs"] },
          }),
        ),
    },
    async args => {
      await authorize?.();
      const result =
        args.mode === "oscillator"
          ? await worker.verifyOscillatorCas(args)
          : await worker.verifyIdentityCas({
              // The schema refuses this mode without its two sides.
              lhs: args.lhs!,
              rhs: args.rhs!,
              symbols: args.symbols,
            });
      await authorize?.();
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.registerTool(
    "adept_units_check",
    {
      description: "Check physical dimensional consistency and unit conversions via Pint.",
      inputSchema: z
        .strictObject({
          mode: z.enum(["oscillator", "convert"]).default("oscillator"),
          value: z.number().optional().describe("Required for the mode convert"),
          fromUnit: z.string().optional().describe("Required for the mode convert"),
          toUnit: z.string().optional().describe("Required for the mode convert"),
          massKg,
          stiffnessNm,
          massUnit: z.string().optional().describe(`${OSCILLATOR}. kilogram if left out`),
          stiffnessUnit: z.string().optional().describe(`${OSCILLATOR}. newton / meter if left out`),
          expectedUnit: z.string().optional().describe(`Unit of the period. ${OSCILLATOR}. second if left out`),
          trajectoryUnit: z.string().optional().describe(`${OSCILLATOR}. meter if left out`),
          expectedLengthUnit: z.string().optional().describe(`${OSCILLATOR}. meter if left out`),
        })
        .superRefine(
          checkMode({
            convert: { needs: ["value", "fromUnit", "toUnit"], takes: [] },
            oscillator: {
              needs: [],
              takes: [
                "massKg",
                "stiffnessNm",
                "massUnit",
                "stiffnessUnit",
                "expectedUnit",
                "trajectoryUnit",
                "expectedLengthUnit",
              ],
            },
          }),
        ),
    },
    async args => {
      await authorize?.();
      const result = await worker.checkUnits(args);
      await authorize?.();
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.registerTool(
    "adept_oscillator_solve",
    {
      description: "Solve the undamped harmonic oscillator with SymPy CAS, Pint SI units, and SciPy ODE verification.",
      inputSchema: z.strictObject({
        massKg: z.number().positive().default(1),
        stiffnessNm: z.number().positive().default(4),
        displacementM: z.number().default(1),
        velocityMs: z.number().default(0),
        toleranceM: z.number().positive().default(1e-6),
        seedUnitError: z.boolean().default(false),
      }),
    },
    async args => {
      await authorize?.();
      const result = await worker.solveOscillator(args);
      await authorize?.();
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.registerTool(
    "adept_numeric_compare",
    {
      description: "Compare two numeric scalars or arrays within absolute and relative tolerances.",
      inputSchema: z.strictObject({
        left: comparedNumbers,
        right: comparedNumbers,
        atol: z.number().nonnegative().default(1e-9),
        rtol: z.number().nonnegative().default(1e-7),
      }),
    },
    async args => {
      await authorize?.();
      const result = await worker.numericCompare(args);
      await authorize?.();
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.registerTool(
    "adept_metrology_propagate",
    {
      description:
        "Propagate measurement uncertainties via JCGM 100 (GUM with correlations & Welch-Satterthwaite) and JCGM 101 (correlated Monte Carlo).",
      inputSchema: z.strictObject({
        formula: z.string().min(1),
        inputs: z.array(
          z
            .strictObject({
              name: z.string().min(1),
              value: z.number(),
              uncertainty: z.number().nonnegative(),
              unit: z.string().optional(),
              type: z.enum(["A", "B"]).optional(),
              dof: z.number().positive().nullable().optional(),
              distribution: z.enum(["normal", "uniform", "triangular", "student_t"]).optional(),
            })
            // The worker would take 5 degrees of freedom instead, and not say so.
            .refine(input => input.distribution !== "student_t" || (input.dof ?? 0) > 2, {
              error: "The distribution student_t needs a dof above 2",
            }),
        ),
        correlations: z
          .array(z.strictObject({ left: z.string(), right: z.string(), r: z.number().min(-1).max(1) }))
          .optional(),
        outputUnit: z.string().optional(),
        coverageProbability: z.number().gt(0).lt(1).default(0.95),
        monteCarloSamples: z.number().int().min(500).max(200000).default(20000),
        seed: z.number().int().default(42),
      }),
    },
    async args => {
      await authorize?.();
      const result = await worker.propagateUncertainty(args);
      await authorize?.();
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.registerTool(
    "adept_metrology_fit",
    {
      description:
        "Weighted nonlinear/linear calibration fit with reduced chi-squared, covariance matrix, residuals, and SVG plot.",
      inputSchema: z.strictObject({
        x: z.array(z.number()).min(3),
        y: z.array(z.number()).min(3),
        sigmaY: z.array(z.number().positive()).optional(),
        model: z.enum(["linear", "quadratic", "power", "exponential"]).default("linear"),
      }),
    },
    async args => {
      await authorize?.();
      const result = await worker.calibrationFit(args);
      await authorize?.();
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.registerTool(
    "adept_metrology_audit_units",
    {
      description:
        "Static AST dimensional audit of Python scientific source code, distinguishing hard errors from warnings. " +
        "It knows units only by the endings of names, such as length_m or time_s, and checks +, -, *, / and functions " +
        "directly on such names. checkedOperations says how many it found. The status nothing_to_check is not a pass: " +
        "the audit says nothing about that source.",
      inputSchema: z.strictObject({
        source: z.string(),
      }),
    },
    async args => {
      await authorize?.();
      const result = await worker.auditUnits(args);
      await authorize?.();
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  return server;
}

const isDirectEntry =
  process.argv[1] && (process.argv[1].endsWith("mcp.ts") || process.argv[1].endsWith("science-mcp.mjs"));

if (isDirectEntry) {
  const server = createScienceMcpServer(new ScienceWorkerClient(), await sessionGuard(process.env));
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
