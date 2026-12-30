import { z } from "zod";
import { sha256Schema } from "./primitives.ts";

export type ReproducibilityCriterion = "bitwise" | "numerical" | "statistical" | "unavailable";

export type ReproducibilityCondition =
  "deterministic_local" | "seeded_stochastic" | "hardware_dependent" | "external_data_bound";

export const SUPPORTED_STATISTICAL_METHODS = ["tost_mean", "ci_equivalence"] as const;
export type StatisticalEquivalenceMethod = (typeof SUPPORTED_STATISTICAL_METHODS)[number];
export const MAX_STATISTICAL_RERUN_RUNS = 200;

export const SUPPORTED_EXECUTION_ENGINES = [
  "adept.notebook",
  "adept.script.python",
  "adept.script.node",
  "adept.science.oscillator",
  "adept.science.calibration",
] as const;
export type ExecutionEngineId = (typeof SUPPORTED_EXECUTION_ENGINES)[number];

export type ExecutionSpec = {
  engineId: ExecutionEngineId;
  engineVersion: string;
  entrypoint: string;
  sourceDigest: string;
  environmentDigest: string;
};

export type ReproducibilityStatisticalSpec = {
  method: StatisticalEquivalenceMethod;
  equivalenceMargin: number;
  confidenceLevel: number;
  runs: number;
  allowPartialSamples?: boolean;
};

export type ReproducibilitySpec = {
  criterion: ReproducibilityCriterion;
  conditions: ReproducibilityCondition[];
  atol?: number;
  rtol?: number;
  statistical?: ReproducibilityStatisticalSpec;
  seeds: Record<string, number>;
  knownNondeterminism: string[];
  environmentDigest: string;
};

// --- V-06.1 ResultManifest v2, ReproducibilitySpec, and Epistemic Graph schemas ---

export const executionSpecSchema = z.object({
  engineId: z.enum(SUPPORTED_EXECUTION_ENGINES),
  engineVersion: z.string().trim().min(1).max(128),
  entrypoint: z.string().trim().min(1).max(512),
  sourceDigest: sha256Schema,
  environmentDigest: sha256Schema,
});

export const reproducibilityStatisticalSchema = z.object({
  method: z.enum(SUPPORTED_STATISTICAL_METHODS),
  equivalenceMargin: z.number().finite().positive(),
  confidenceLevel: z.number().finite().gt(0).lt(1),
  runs: z.number().int().min(2).max(MAX_STATISTICAL_RERUN_RUNS),
  allowPartialSamples: z.boolean().default(false),
});

export const reproducibilitySpecSchema = z
  .object({
    criterion: z.enum(["bitwise", "numerical", "statistical", "unavailable"]),
    conditions: z
      .array(z.enum(["deterministic_local", "seeded_stochastic", "hardware_dependent", "external_data_bound"]))
      .min(0),
    atol: z.number().finite().nonnegative().optional(),
    rtol: z.number().finite().nonnegative().optional(),
    statistical: reproducibilityStatisticalSchema.optional(),
    seeds: z.record(z.string(), z.number().int()).default({}),
    knownNondeterminism: z.array(z.string().max(512)).default([]),
    environmentDigest: sha256Schema,
  })
  .refine(v => v.criterion !== "statistical" || v.statistical !== undefined, {
    message: "statistical criterion requires a statistical equivalence specification",
  });

export const reproducibilityVerificationSchema = z.object({
  verificationId: z.string().trim().min(1).max(256),
  attemptId: z.string().trim().min(1).max(256),
  criterion: z.enum(["bitwise", "numerical", "statistical"]),
  passed: z.boolean(),
  runsRequested: z.number().int().min(1).optional(),
  runsExecuted: z.number().int().min(0),
  runsValid: z.number().int().min(0).optional(),
  runsFailed: z.number().int().min(0).optional(),
  method: z.enum(SUPPORTED_STATISTICAL_METHODS).optional(),
  pValue: z.number().finite().nullable().optional(),
  ciLow: z.number().finite().nullable().optional(),
  ciHigh: z.number().finite().nullable().optional(),
  environmentMatched: z.boolean().optional(),
  expectedEnvironmentDigest: sha256Schema.optional(),
  observedEnvironmentDigest: sha256Schema.optional(),
  sandboxDriver: z.string().max(64).optional(),
  observedValue: z.number().finite().nullable().optional(),
  originalValue: z.number().finite().nullable().optional(),
  maxAbsDiff: z.number().finite().nonnegative().nullable().optional(),
  maxRelDiff: z.number().finite().nonnegative().nullable().optional(),
  observedDigest: sha256Schema.optional(),
  originalDigest: sha256Schema.optional(),
  details: z.string().max(2048),
  verifiedAt: z.string().max(128),
});

export type ReproducibilityVerification = z.infer<typeof reproducibilityVerificationSchema>;
