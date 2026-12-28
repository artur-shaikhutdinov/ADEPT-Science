import { z } from "zod";
import { bindingId, sha256Schema, bindingIdSchema } from "./primitives.ts";

export type ScientificCheckIdentity = {
  checkId?: string;
  name?: string;
  engine?: string;
  criterion?: string;
  observed?: unknown;
  expected?: unknown;
  tolerance?: unknown;
  unit?: string;
  passed?: boolean;
  blocking?: boolean;
  // Manifest checks and verifications carry different kinds of details; deduplication does not read them.
  details?: unknown;
};

/**
 * Unified scientific check deduplication shared across Inspector, ComparisonPanel,
 * EvidencePacket, and tests.
 *
 * Rules:
 * 1. Richer `verifications` entries (carrying engine/expected/tolerance/checkId) are preferred.
 * 2. Truly independent verifications (distinct `checkId` or distinct `(name, engine, criterion, observed)`)
 *    are preserved.
 * 3. `manifest.checks` entries without a specific engine (or `engine === "manifest"`) are treated as
 *    summary mirrors and suppressed when a richer verification already covers the same normalized `name`
 *    (and `passed` state), preventing double counting (e.g. 6/6 instead of 3/3).
 */
export function deduplicateScientificChecks<T extends ScientificCheckIdentity>(
  manifestChecks?: readonly T[] | null,
  verifications?: readonly T[] | null,
): T[] {
  const out: T[] = [];
  const seenCheckIds = new Set<string>();
  const seenVerifSignatures = new Set<string>();
  const verifiedNames = new Set<string>();

  for (const v of verifications ?? []) {
    if (!v || !v.name) continue;
    const normName = v.name.trim().toLowerCase();
    const normEngine = (v.engine || "").trim().toLowerCase();
    const checkId = typeof v.checkId === "string" && v.checkId.trim() ? v.checkId.trim() : "";
    const sig = `${normName}::${normEngine}::${String(v.criterion ?? "").trim()}::${String(v.observed ?? "")}::${String(v.passed ?? "")}`;

    if (checkId) {
      if (seenCheckIds.has(checkId)) continue;
      seenCheckIds.add(checkId);
    } else {
      if (seenVerifSignatures.has(sig)) continue;
      seenVerifSignatures.add(sig);
    }
    verifiedNames.add(`${normName}::${String(v.passed ?? "")}`);
    out.push(v);
  }

  const seenManifest = new Set<string>();
  for (const m of manifestChecks ?? []) {
    if (!m || !m.name || (m.checkId && seenCheckIds.has(m.checkId))) continue;
    const normName = m.name.trim().toLowerCase();
    const normEngine = (m.engine || "").trim().toLowerCase();
    const isManifestMirror = !normEngine || normEngine === "manifest";
    if (isManifestMirror && verifiedNames.has(`${normName}::${String(m.passed ?? "")}`)) {
      continue;
    }
    const mSig = `${normName}::${normEngine || "manifest"}::${String(m.criterion ?? "").trim()}::${String(m.observed ?? "")}::${String(m.passed ?? "")}`;
    if (seenManifest.has(mSig) || seenVerifSignatures.has(mSig)) continue;
    seenManifest.add(mSig);
    out.push(m);
  }

  return out;
}

export type VerificationEngine = "cas" | "ode" | "units" | "script" | "metrology" | "lean" | "ml" | "custom";

export const verificationCheckSchema = z.object({
  checkId: z.string().trim().min(1).max(256),
  targetAttempt: z.string().trim().min(1).max(256),
  artifactId: z.string().trim().min(1).max(256).optional(),
  bindingId: bindingIdSchema.default(bindingId),
  name: z.string().trim().min(1).max(256),
  engine: z.enum(["cas", "ode", "units", "script", "metrology", "lean", "ml", "custom"]),
  criterion: z.string().trim().min(1).max(1024),
  observed: z.union([z.number().finite(), z.string().max(1024)]),
  expected: z.union([z.number().finite(), z.string().max(1024)]).optional(),
  tolerance: z.number().finite().nonnegative().optional(),
  unit: z.string().max(128).optional(),
  passed: z.boolean(),
  blocking: z.boolean().default(true),
  sourceDigest: sha256Schema,
  envDigest: sha256Schema,
  details: z.record(z.string(), z.unknown()).optional(),
});

export type VerificationCheck = z.infer<typeof verificationCheckSchema>;
/** A check as a client sends it: a field with a default may be left out. */
export type VerificationCheckInput = z.input<typeof verificationCheckSchema>;

/** The versions that a computed result depends on. A receipt records them as `environmentDigest`. */
export type ScienceEnvironment = { python: string; sympy: string; scipy: string; numpy: string; pint: string };

export const SYMBOL_ASSUMPTIONS = ["real", "positive", "nonnegative", "integer", "complex"] as const;
export type SymbolAssumption = (typeof SYMBOL_ASSUMPTIONS)[number];

export type OscillatorCasResult = {
  passed: boolean;
  residual: number;
  formulaLatex: string;
  period: number;
  omega: number;
  criterion: string;
};

/** The mode "oscillator" of `science.units.check`: the dimension of the period, and the length unit of the trajectory. */
export type OscillatorUnitsResult = {
  passed: boolean;
  /** Null if the units of mass and stiffness give no time. */
  period: number | null;
  periodUnit: string;
  periodDimensionality: string;
  trajectoryUnit: string;
  expectedLengthUnit: string;
  /** One trajectory unit in the expected one: 1 if they agree, null if they are not both lengths. */
  scaleFactor: number | null;
  /** Null if the check passed. */
  error: string | null;
};

/** The mode "convert". If it failed there is an `error` and both dimensions, else the other fields. */
export type UnitConversionResult = {
  passed: boolean;
  value?: number;
  unit?: string;
  dimensionality?: string;
  error?: string;
  fromDimensionality?: string;
  toDimensionality?: string;
};

export type UnitsCheckResult = { passed: boolean } & Partial<OscillatorUnitsResult> &
  Omit<UnitConversionResult, "error">;

export type IdentityCasResult = {
  passed: boolean;
  status: "passed" | "failed" | "inconclusive";
  assumptions: Record<string, string>;
  lhs: string;
  rhs: string;
  simplifiedDiff: string;
  lhsLatex: string;
  rhsLatex: string;
};

export const UNCERTAINTY_DISTRIBUTIONS = ["normal", "uniform", "triangular", "student_t"] as const;

export type UncertaintyReport = {
  formula: string;
  formulaLatex: string;
  value: number;
  unit: string | null;
  temperatureSemantics?: "absolute" | "interval" | null;
  uncertaintyGUM: number;
  expandedUncertaintyGUM: number;
  coverageFactor: number;
  effectiveDof: number | null;
  coverageProbability: number;
  uncertaintyMC: number;
  mcMean: number;
  mcMedian: number;
  intervalLow: number;
  intervalHigh: number;
  asymmetric: boolean;
  nearZero: boolean;
  absDiffMean: number;
  absDiffStd: number;
  relDiffPct: number | null;
  gumMcConsistent: boolean;
  convergence: {
    samples: number;
    seed: number;
    halfMeanDiff: number;
    halfStdDiff: number;
    converged: boolean;
  };
  budget: Array<{
    name: string;
    value: number;
    uncertainty: number;
    unit: string | null;
    type: string;
    dof: number | null;
    distribution: string;
    sensitivity: number;
    varianceContribution: number;
    sharePct: number;
  }>;
  correlationMatrix?: number[][];
  /** Only pairs of inputs that correlate. */
  covarianceTerms?: { left: string; right: string; varianceContribution: number }[];
};

export const CALIBRATION_MODELS = ["linear", "quadratic", "power", "exponential"] as const;

export type CalibrationFitResult = {
  model: string;
  parameters: Record<string, number>;
  uncertainties: Record<string, number | null>;
  covarianceMatrix: Array<Array<number | null>>;
  chi2: number;
  dof: number;
  reducedChi2: number | null;
  r2: number | null;
  residuals: number[];
  series: {
    x: number[];
    y: number[];
    sigmaY: number[] | null;
    yFit: number[];
    residuals: number[];
  };
  svg: string;
};

export type UnitAuditResult = {
  /** Only if the audit has checked at least one operation and found no error. */
  passed: boolean;
  status: "passed" | "failed" | "nothing_to_check";
  /**
   * How many operations the audit could check. It knows a unit only by the ending of a name (`length_m`), so it says
   * nothing about the rest of the source.
   */
  checkedOperations: number;
  errorCount: number;
  warningCount: number;
  findings: Array<{
    severity: "error" | "warning";
    code: string;
    line: number;
    message: string;
    explanation: string;
  }>;
};
