import { leanTarget, type LeanView } from "../lean.ts";
import { unitSkillInputSchema, type UnitSkillReceipt } from "../skills.ts";
import { z } from "zod";
import {
  CALIBRATION_MODELS,
  sha256Schema,
  SYMBOL_ASSUMPTIONS,
  UNCERTAINTY_DISTRIBUTIONS,
  verificationCheckSchema,
  type CalibrationFitResult,
  type EventRecord,
  type IdentityCasResult,
  type OscillatorCasResult,
  type ReproducibilityVerification,
  type ScienceEnvironment,
  type UncertaintyReport,
  type UnitAuditResult,
  type UnitsCheckResult,
} from "../browser.ts";
import type { AttemptEvidence } from "./graph.ts";
import {
  returns,
  optional,
  text,
  notAnObject,
  requiredText,
  asSent,
  numeric,
  textOrNumber,
  requiredTextOrNumber,
  projectId,
  requestId,
} from "./shared.ts";

/** A mass or a stiffness: the worker would divide by 0, or answer for two negative ones. */
const positive = (name: string) => numeric(name).pipe(z.number().positive({ error: `${name} must be above 0` }));

/** One of `values`, in upper or lower case. */
const oneOf = <T extends string>(name: string, values: readonly T[]) =>
  z.custom<T>().transform((value: unknown, ctx): T => {
    const found = typeof value === "string" && values.find(v => v.toLowerCase() === value.toLowerCase());
    if (found) return found;
    ctx.addIssue({ code: "custom", message: `${name} must be one of: ${values.join(", ")}` });
    return z.NEVER;
  });

/** An input of an uncertainty budget. */
const measured = z
  .strictObject(
    {
      name: requiredText("name of an input"),
      value: numeric("value of an input"),
      uncertainty: numeric("uncertainty of an input"),
      unit: optional(text("unit of an input")),
      type: oneOf("type of an input", ["A", "B"]).optional(),
      /** Null means infinitely many. */
      dof: optional(numeric("dof of an input")),
      distribution: oneOf("distribution of an input", UNCERTAINTY_DISTRIBUTIONS).optional(),
    },
    { error: notAnObject("Each input must be an object") },
  )
  // The worker would sample a distribution with 5 degrees of freedom instead, and not say so.
  .refine(input => input.distribution !== "student_t" || (input.dof ?? 0) > 2, {
    error: "The distribution student_t needs a dof above 2",
  });

/** Refuses the fields that only another mode uses. Null counts as left out. */
function refuseFields<P extends object>(
  params: P,
  names: readonly (keyof P & string)[],
  mode: string,
  ctx: z.RefinementCtx,
) {
  const given = names.filter(name => params[name] != null);
  if (given.length) ctx.addIssue({ code: "custom", message: `Only the mode "${mode}" uses ${given.join(", ")}` });
}

/** What `science.units.check` takes for the oscillator. */
const oscillatorUnits = [
  "massKg",
  "stiffnessNm",
  "massUnit",
  "stiffnessUnit",
  "expectedUnit",
  "trajectoryUnit",
  "expectedLengthUnit",
] as const;

/** The fields of the mode that was asked for. */
export type CasVerifyResult = { passed: boolean } & Partial<OscillatorCasResult & IdentityCasResult>;

export const scienceMethods = {
  "science.lean.check": returns<LeanView>()({
    params: leanTarget.extend({ projectId, requestId: z.uuid() }),
    errors: ["PROJECT_NOT_OPEN", "CONFIG_CONFLICT", "REQUEST_ID_REUSED", "INVALID_REQUEST"],
  }),
  "science.lean.latest": returns<LeanView | null>()({
    params: leanTarget.extend({ projectId }),
    errors: ["PROJECT_NOT_OPEN", "CONFIG_CONFLICT"],
  }),
  "skill.runUnits": returns<UnitSkillReceipt>()({
    params: z.strictObject({
      projectId,
      requestId: requiredText("requestId").pipe(z.string().max(160)),
      pinEventId: z.uuid(),
      input: unitSkillInputSchema,
    }),
    errors: ["PROJECT_NOT_OPEN", "CONFIG_CONFLICT", "REQUEST_ID_REUSED"],
  }),
  // The calculations refuse unknown fields: with a misspelled `massKG` they would run with the default mass. A field of
  // the other mode is refused too, as in the tools of the agents: the answer would be about something that nobody asked.
  "science.env": returns<ScienceEnvironment>()({ params: z.strictObject({}), errors: [] }),
  /** With the mode "oscillator" the period of an oscillator, otherwise whether `lhs` equals `rhs`. */
  "science.cas.verify": returns<CasVerifyResult>()({
    params: z
      .strictObject({
        mode: optional(text("mode")),
        massKg: positive("massKg").optional(),
        stiffnessNm: positive("stiffnessNm").optional(),
        displacementM: numeric("displacementM").optional(),
        velocityMs: numeric("velocityMs").optional(),
        lhs: textOrNumber("lhs").optional(),
        rhs: textOrNumber("rhs").optional(),
        symbols: optional(z.array(text("symbol"), { error: "symbols must be a list of strings" })),
        assumptions: optional(
          z.record(
            z.string(),
            z.enum(SYMBOL_ASSUMPTIONS, { error: `An assumption must be one of: ${SYMBOL_ASSUMPTIONS.join(", ")}` }),
            { error: "assumptions must be an object" },
          ),
        ),
      })
      .superRefine((p, ctx) =>
        p.mode === "oscillator"
          ? refuseFields(p, ["lhs", "rhs", "symbols", "assumptions"], "identity", ctx)
          : refuseFields(p, ["massKg", "stiffnessNm", "displacementM", "velocityMs"], "oscillator", ctx),
      )
      // A side that is missing, for example misspelled, must not count as 0: `{}` would be a proof.
      .refine(p => p.mode === "oscillator" || p.lhs?.trim(), { error: "lhs is required" })
      .refine(p => p.mode === "oscillator" || p.rhs?.trim(), { error: "rhs is required" }),
    errors: [],
  }),
  "science.units.check": returns<UnitsCheckResult>()({
    params: z
      .strictObject({
        /** The oscillator if it is left out. Another mode is refused: the worker would check the oscillator instead. */
        mode: optional(z.enum(["oscillator", "convert"], { error: "mode must be oscillator or convert" })),
        value: numeric("value").optional(),
        fromUnit: text("fromUnit").optional(),
        toUnit: text("toUnit").optional(),
        massKg: positive("massKg").optional(),
        stiffnessNm: positive("stiffnessNm").optional(),
        massUnit: text("massUnit").optional(),
        stiffnessUnit: text("stiffnessUnit").optional(),
        expectedUnit: text("expectedUnit").optional(),
        trajectoryUnit: text("trajectoryUnit").optional(),
        expectedLengthUnit: text("expectedLengthUnit").optional(),
      })
      .superRefine((p, ctx) =>
        p.mode === "convert"
          ? refuseFields(p, oscillatorUnits, "oscillator", ctx)
          : refuseFields(p, ["value", "fromUnit", "toUnit"], "convert", ctx),
      )
      // For Pint an empty unit is dimensionless: two of them would pass, and no unit was checked.
      .refine(p => p.mode !== "convert" || (p.value !== undefined && p.fromUnit?.trim() && p.toUnit?.trim()), {
        error: "value, fromUnit and toUnit are required",
      }),
    errors: [],
  }),
  /** The handler asks for the `requestId`, which the other methods may leave out. */
  "science.oscillator.editStiffness": returns<{ target: string }>()({
    params: z.strictObject({ projectId, requestId, expectedTarget: sha256Schema, stiffnessNm: z.number().positive() }),
    invalid: "Positive stiffness, target digest and request ID required",
    errors: ["PROJECT_NOT_OPEN", "REVIEW_CONFLICT", "REQUEST_ID_REUSED", "CORRUPT_STORE", "RECOVERY_REQUIRED"],
  }),
  /**
   * An attempt that has a result already is not run again: its result comes back, whatever the numbers are. So it is the run
   * that refuses a mass, a stiffness or a tolerance that is not above 0, and not the schema.
   */
  "science.oscillator.run": returns<AttemptEvidence>()({
    params: z.strictObject({
      projectId,
      attemptId: requiredTextOrNumber("attemptId"),
      /** Empty means the default binding. */
      bindingId: optional(textOrNumber("bindingId")),
      massKg: numeric("massKg").optional(),
      stiffnessNm: numeric("stiffnessNm").optional(),
      displacementM: numeric("displacementM").optional(),
      velocityMs: numeric("velocityMs").optional(),
      toleranceM: numeric("toleranceM").optional(),
      seedUnitError: optional(z.boolean({ error: "seedUnitError must be a boolean" })),
      /** False: the run does not make its inputs the target of the binding. */
      updateTarget: optional(z.boolean({ error: "updateTarget must be a boolean" })),
    }),
    errors: [
      "PROJECT_NOT_OPEN",
      "ATTEMPT_UNCERTAIN",
      "ATTEMPT_ACTIVE",
      "REQUEST_ID_REUSED",
      "CORRUPT_STORE",
      "RECOVERY_REQUIRED",
    ],
  }),
  /** Unknown fields of the `check` are no mistake: the journal keeps them. */
  "science.verify.record": returns<EventRecord>()({
    params: z.strictObject({ projectId, requestId, check: asSent(verificationCheckSchema) }),
    invalid: "Invalid VerificationCheck payload",
    errors: ["PROJECT_NOT_OPEN", "ATTEMPT_NOT_FOUND", "REQUEST_ID_REUSED", "RECOVERY_REQUIRED"],
  }),
  "science.metrology.propagate": returns<UncertaintyReport>()({
    params: z.strictObject({
      formula: requiredText("formula"),
      inputs: z
        .array(measured, { error: "inputs must be a list" })
        .min(1, { error: "inputs must have at least one entry" }),
      correlations: optional(
        z.array(
          z.strictObject(
            {
              left: text("left of a correlation"),
              right: text("right of a correlation"),
              r: numeric("r of a correlation"),
            },
            { error: notAnObject("Each correlation must be an object") },
          ),
          { error: "correlations must be a list" },
        ),
      ),
      correlationMatrix: optional(
        z.array(
          z.array(numeric("An entry of correlationMatrix"), { error: "correlationMatrix must be a list of lists" }),
          {
            error: "correlationMatrix must be a list of lists",
          },
        ),
      ),
      outputUnit: optional(text("outputUnit")),
      coverageProbability: numeric("coverageProbability").optional(),
      /** The limits of the worker, which would silently take the nearest one. */
      monteCarloSamples: numeric("monteCarloSamples")
        .pipe(
          z
            .number()
            .int({ error: "monteCarloSamples must be a whole number" })
            .min(500, { error: "monteCarloSamples must be between 500 and 200000" })
            .max(200_000, { error: "monteCarloSamples must be between 500 and 200000" }),
        )
        .optional(),
      seed: numeric("seed")
        .pipe(z.number().int({ error: "seed must be a whole number" }))
        .optional(),
    }),
    errors: [],
  }),
  "science.metrology.fit": returns<CalibrationFitResult>()({
    params: z.strictObject({
      x: z.array(numeric("An entry of x"), { error: "x must be a list of numbers" }),
      y: z.array(numeric("An entry of y"), { error: "y must be a list of numbers" }),
      sigmaY: optional(z.array(numeric("An entry of sigmaY"), { error: "sigmaY must be a list of numbers" })),
      model: oneOf("model", CALIBRATION_MODELS).optional(),
    }),
    errors: [],
  }),
  "science.metrology.auditUnits": returns<UnitAuditResult>()({
    params: z.strictObject({ source: text("source") }),
    errors: [],
  }),
  "project.rerunVerify": returns<ReproducibilityVerification>()({
    params: z.object({ projectId, requestId, attemptId: requiredTextOrNumber("attemptId") }),
    errors: [
      "PROJECT_NOT_OPEN",
      "ATTEMPT_NOT_FOUND",
      "UNAUTHORIZED",
      "CONFIG_CONFLICT",
      "INVALID_REQUEST",
      "REPRODUCIBILITY_FAILED",
      "REQUEST_ID_REUSED",
      "EXTERNAL_DATA_MISSING",
      "CORRUPT_STORE",
      "RECOVERY_REQUIRED",
    ],
  }),
};
