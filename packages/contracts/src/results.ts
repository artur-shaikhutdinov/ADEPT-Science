import { z } from "zod";
import { ServiceError } from "./failures.ts";
import { bindingId, sha256Schema, bindingIdSchema } from "./primitives.ts";
import {
  executionSpecSchema,
  reproducibilitySpecSchema,
  type ExecutionSpec,
  type ReproducibilitySpec,
} from "./reproducibility.ts";

export type CellExecution = {
  executionId: string;
  cell: string;
  revision: string;
  epoch: string;
  predecessors: string[] | null;
  kernelInstanceId?: string;
  dependencyKind?: "observed" | "conservative" | "unknown";
  output?: string;
};

export type Attempt = {
  attemptId: string;
  inputRevision: string;
  source: string;
  environment: string;
};

export type Check = {
  name: string;
  criterion: string;
  observed: number;
  passed: boolean;
};

export type TypedArtifactKind = "quantity" | "table" | "figure" | "proof" | "metrics" | "dataset_ref" | "custom";

export type TypedArtifactRef = z.infer<typeof typedArtifactRefSchema>;

/** A page of the bytes of an artifact, or of a part of it. */
export type ArtifactContent = {
  digest: string;
  mediaType: string;
  totalBytes: number;
  offset: number;
  byteLength: number;
  encoding: "base64" | "utf8";
  data: string;
  /** Null after the last page. */
  nextOffset: number | null;
};

export type ResultManifestV2Check = {
  checkId?: string;
  artifactId?: string;
  name: string;
  engine?: string;
  criterion: string;
  observed: number | string | null;
  expected?: number | string | null;
  tolerance?: number;
  unit?: string;
  passed: boolean;
  blocking?: boolean;
  details?: Record<string, unknown>;
};

export type ResultManifestV2 = {
  schema: 2;
  attempt: Attempt;
  bindingId: string;
  domain?: "physics" | "engineering" | "mathematics" | "cs_ml" | "general";
  sourceDigest: string;
  environmentDigest: string;
  inputDigests: Record<string, string>;
  artifacts: TypedArtifactRef[];
  primaryArtifactId: string;
  checks: ResultManifestV2Check[];
  reproducibility: ReproducibilitySpec;
  execution?: ExecutionSpec;
  metadata?: Record<string, unknown>;
};

export type ResultManifest = ResultManifestV2;

export type NormalizedResultManifest = {
  schema: 2;
  attempt: Attempt;
  bindingId: string;
  primaryArtifactDigest: string;
  primaryValue: number | null;
  primaryUnit: string | null;
  primaryLabel: string;
  artifacts: TypedArtifactRef[];
  checks: ResultManifestV2Check[];
  sourceDigest: string;
  environmentDigest: string;
  inputDigests: Record<string, string>;
  reproducibility: ReproducibilitySpec | null;

  raw: ResultManifest;
};

export function normalizeResultManifest(
  manifest: ResultManifest,
  defaultBinding = bindingId,
): NormalizedResultManifest {
  const primary = manifest.artifacts.find(a => a.artifactId === manifest.primaryArtifactId)!;
  const primaryDigest = primary.digest;
  const primaryValue =
    primary?.kind === "quantity" && typeof primary.value === "number" && Number.isFinite(primary.value)
      ? primary.value
      : null;
  const primaryUnit = primary?.kind === "quantity" && typeof primary.unit === "string" ? primary.unit : null;
  return {
    schema: 2,
    attempt: manifest.attempt,
    bindingId: manifest.bindingId || defaultBinding,
    primaryArtifactDigest: primaryDigest,
    primaryValue,
    primaryUnit,
    primaryLabel: primary?.label ?? manifest.bindingId,
    artifacts: manifest.artifacts,
    checks: manifest.checks,
    sourceDigest: manifest.sourceDigest,
    environmentDigest: manifest.environmentDigest,
    inputDigests: manifest.inputDigests,
    reproducibility: manifest.reproducibility,
    raw: manifest,
  };
}

export function provenance(trace: CellExecution[], id: string, currentRevisions?: ReadonlyMap<string, string>) {
  const unknown: { status: "unknown"; execution?: never; predecessors?: never } = { status: "unknown" };
  const positions = new Map<string, number>();
  for (const [index, step] of trace.entries()) {
    if (positions.has(step.executionId)) return unknown;
    positions.set(step.executionId, index);
  }
  const end = positions.get(id);
  if (end === undefined) return unknown;
  const result = trace[end];
  const dependencies = new Set([end]);
  const predecessors: CellExecution[] = [];
  const outdated: CellExecution[] = [];
  let conservative = false;
  for (let at = end; at >= 0; at--) {
    if (!dependencies.has(at)) continue;
    const step = trace[at];
    if (
      !step.revision ||
      !step.epoch ||
      !step.predecessors ||
      step.dependencyKind === "unknown" ||
      step.epoch !== result.epoch ||
      step.kernelInstanceId !== result.kernelInstanceId
    )
      return unknown;
    if (step.dependencyKind === "conservative") conservative = true;
    if (currentRevisions && currentRevisions.get(step.cell) !== step.revision) outdated.push(step);
    let last = -1;
    for (const parent of step.predecessors) {
      const index = positions.get(parent);
      if (index === undefined || index >= at || index <= last) return unknown;
      last = index;
      if (at === end) predecessors.push(trace[index]);
      dependencies.add(index);
    }
  }
  return {
    status: conservative ? ("conservative" as const) : ("observed" as const),
    execution: result,
    predecessors,
    ...(currentRevisions
      ? {
          outdated: outdated.reverse().map(({ cell, executionId, revision }) => ({
            cell,
            executionId,
            revision,
            currentRevision: currentRevisions.get(cell) ?? null,
          })),
        }
      : {}),
  };
}

const idText = z.string().trim().min(1).max(256);
const axis = z.strictObject({
  semanticId: idText,
  label: idText,
  unit: idText,
  scale: z.enum(["linear", "log"]).optional(),
});
const samples = z.array(z.number().nullable());
export const scientificPlotSchema = z
  .strictObject({
    schema: z.literal("adept.plot.v1"),
    title: idText,
    xAxis: axis,
    yAxis: axis,
    series: z
      .array(
        z
          .strictObject({
            id: idText,
            label: idText,
            x: z.array(z.number()).min(1),
            y: samples,
            yErr: samples.optional(),
            yLow: samples.optional(),
            yHigh: samples.optional(),
            role: z.enum(["data", "reference", "fit", "residual"]).optional(),
          })
          .refine(
            r =>
              [r.y, r.yErr, r.yLow, r.yHigh].every(v => !v || v.length === r.x.length) &&
              !!r.yLow === !!r.yHigh &&
              !(r.yErr && r.yLow) &&
              !r.yErr?.some(v => v !== null && v < 0) &&
              !r.yLow?.some((v, i) => (v === null ? r.yHigh![i] !== null : r.yHigh![i] === null || v > r.yHigh![i])),
            "Invalid series",
          ),
      )
      .min(1),
  })
  .refine(p => new Set(p.series.map(s => s.id)).size === p.series.length);
const columns = z
  .array(
    z.strictObject({
      id: idText,
      label: idText,
      type: z.enum(["number", "integer", "boolean", "string", "datetime"]),
      unit: idText.optional(),
      nullable: z.boolean(),
      semanticId: idText.optional(),
    }),
  )
  .min(1)
  .refine(c => new Set(c.map(x => x.id)).size === c.length);
const rows = z.array(z.array(z.union([z.number(), z.boolean(), z.string(), z.null()])));
export const scientificTableSchema = z.strictObject({ schema: z.literal("adept.table.v1"), columns, rows }).refine(
  t =>
    t.rows.every(
      r =>
        r.length === t.columns.length &&
        r.every((v, i) => {
          const c = t.columns[i];
          return v === null
            ? c.nullable
            : c.type === "integer"
              ? Number.isSafeInteger(v)
              : c.type === "datetime"
                ? typeof v === "string" && Number.isFinite(Date.parse(v))
                : typeof v === c.type;
        }),
    ),
  "Invalid table cell or width",
);
export type ScientificTablePayload = z.infer<typeof scientificTableSchema>;
export type ScientificPlotPayload = z.infer<typeof scientificPlotSchema>;

const common = {
  artifactSchemaVersion: z.literal(2),
  artifactId: z.string().trim().min(1).max(256),
  semanticId: idText.optional(),
  label: z.string().trim().min(1).max(512),
  role: z.enum(["primary", "supporting", "diagnostic", "input", "figure", "table", "proof"]).optional(),
  bindingId: bindingIdSchema.optional(),
  digest: sha256Schema,
  mediaType: idText.optional(),
  bytes: z.number().int().nonnegative().optional(),
  packaged: z.literal(true).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
};
export const typedArtifactRefSchema = z.discriminatedUnion("kind", [
  z
    .strictObject({
      ...common,
      kind: z.literal("quantity"),
      value: z.number().nullable(),
      missingReason: idText.optional(),
      unit: idText,
      temperatureSemantics: z.enum(["absolute", "interval"]).optional(),
      uncertaintyBudgetDigest: sha256Schema.optional(),
      uncertaintyGUM: z.number().finite().nonnegative().nullable().optional(),
      uncertaintyMC: z.number().finite().nonnegative().nullable().optional(),
      coverageFactor: z.number().finite().positive().nullable().optional(),
      effectiveDof: z.number().finite().positive().nullable().optional(),
      coverageProbability: z.number().finite().gt(0).lt(1).nullable().optional(),
      intervalLow: z.number().finite().nullable().optional(),
      intervalHigh: z.number().finite().nullable().optional(),
      asymmetric: z.boolean().optional(),
      nearZero: z.boolean().optional(),
      relDiffPct: z.number().finite().nonnegative().nullable().optional(),
      method: z.string().max(128).optional(),
    })
    .refine(
      q =>
        (q.value === null) === !!q.missingReason &&
        (q.intervalLow == null ? q.intervalHigh == null : q.intervalHigh != null && q.intervalLow <= q.intervalHigh),
    ),
  z
    .strictObject({
      ...common,
      kind: z.literal("figure"),
      mediaType: z.enum(["image/svg+xml", "image/png", "image/jpeg", "image/webp"]),
      generator: idText.optional(),
      generatorVersion: idText.optional(),
      generatorSourceDigest: sha256Schema.optional(),
      seriesDigest: sha256Schema.optional(),
      xAxis: axis.optional(),
      yAxis: axis.optional(),
      origin: z.enum(["numeric", "image", "historical"]).default("image"),
    })
    .refine(a => a.origin !== "numeric" || !!(a.seriesDigest && a.xAxis && a.yAxis)),
  z
    .strictObject({
      ...common,
      kind: z.literal("table"),
      format: z.enum(["json", "csv", "tsv"]),
      columns,
      rowCount: z.number().int().nonnegative(),
      blocks: z
        .array(
          z.strictObject({
            digest: sha256Schema,
            bytes: z.number().int().positive(),
            rows: z.number().int().positive(),
          }),
        )
        .nonempty()
        .optional(),
      previewRows: rows.optional(),
    })
    .refine(
      a =>
        (!a.blocks || (a.format === "csv" && a.blocks.reduce((sum, b) => sum + b.rows, 0) === a.rowCount)) &&
        (!a.previewRows ||
          (a.previewRows.length <= Math.min(20, a.rowCount) &&
            scientificTableSchema.safeParse({
              schema: "adept.table.v1",
              columns: a.columns,
              rows: a.previewRows,
            }).success)),
    ),
  z
    .strictObject({
      ...common,
      kind: z.literal("proof"),
      theorem: idText,
      toolchain: idText,
      leanVersion: idText,
      sourceDigest: sha256Schema,
      reportDigest: sha256Schema.optional(),
      dependencies: z.array(idText).optional(),
      status: z.enum(["verified", "blocked", "unchecked"]),
      sorryCount: z.number().int().nonnegative(),
      axioms: z.array(idText),
      unapprovedAxioms: z.array(idText),
      usesNativeDecide: z.boolean(),
    })
    .refine(
      a => a.status !== "verified" || (!a.sorryCount && !a.unapprovedAxioms.length && !a.axioms.includes("sorryAx")),
    ),
  z.strictObject({
    ...common,
    kind: z.literal("metrics"),
    modelName: idText,
    backend: idText,
    device: idText,
    seed: z.number().int(),
    scalars: z.record(idText, z.number()),
    hyperparameters: z.record(idText, z.unknown()),
    splitDigest: sha256Schema,
    parameterCount: z.number().int().nonnegative().optional(),
    definitions: z
      .record(
        idText,
        z.strictObject({
          id: idText,
          split: z.enum(["train", "validation", "test"]),
          direction: z.enum(["minimize", "maximize", "neutral"]),
          unit: idText,
          seriesId: idText.optional(),
        }),
      )
      .optional(),
    curvesDigest: sha256Schema.optional(),
  }),
  z
    .strictObject({
      ...common,
      kind: z.literal("dataset_ref"),
      bytes: z.number().int().nonnegative(),
      packaged: z.boolean(),
      dataset: z
        .strictObject({ datasetId: idText, revision: z.number().int().positive(), schemaDigest: sha256Schema })
        .optional(),
      externalUri: z.string().min(1).optional(),
    })
    .refine(a => a.packaged || !!a.externalUri),
  z.strictObject({
    ...common,
    kind: z.literal("custom"),
    mediaType: idText,
    display: z.enum(["json", "text", "markdown", "download"]),
  }),
]);

export const resultManifestV2CheckSchema = z.object({
  checkId: z.string().trim().min(1).max(256).optional(),
  artifactId: z.string().trim().min(1).max(256).optional(),
  name: z.string().trim().min(1).max(256),
  engine: z.string().trim().max(64).optional(),
  criterion: z.string().trim().min(1).max(1024),
  observed: z.union([z.number().finite(), z.string().max(1024)]).nullable(),
  expected: z
    .union([z.number().finite(), z.string().max(1024)])
    .nullable()
    .optional(),
  tolerance: z.number().finite().nonnegative().optional(),
  unit: z.string().max(128).optional(),
  passed: z.boolean(),
  blocking: z.boolean().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export function checkManifestV2ProvenanceInvariants(m: ResultManifestV2): string[] {
  const issues: string[] = [];
  if (m.attempt.source !== m.sourceDigest) {
    issues.push(`attempt.source (${m.attempt.source.slice(0, 12)}) !== sourceDigest (${m.sourceDigest.slice(0, 12)})`);
  }
  if (m.execution && m.execution.sourceDigest !== m.sourceDigest) {
    issues.push(
      `execution.sourceDigest (${m.execution.sourceDigest.slice(0, 12)}) !== sourceDigest (${m.sourceDigest.slice(0, 12)})`,
    );
  }
  if (m.attempt.environment !== m.environmentDigest) {
    issues.push(
      `attempt.environment (${m.attempt.environment.slice(0, 12)}) !== environmentDigest (${m.environmentDigest.slice(0, 12)})`,
    );
  }
  if (m.reproducibility.environmentDigest !== m.environmentDigest) {
    issues.push(
      `reproducibility.environmentDigest (${m.reproducibility.environmentDigest.slice(0, 12)}) !== environmentDigest (${m.environmentDigest.slice(0, 12)})`,
    );
  }
  if (m.execution && m.execution.environmentDigest !== m.environmentDigest) {
    issues.push(
      `execution.environmentDigest (${m.execution.environmentDigest.slice(0, 12)}) !== environmentDigest (${m.environmentDigest.slice(0, 12)})`,
    );
  }
  return issues;
}

export function assertManifestV2ProvenanceInvariants(m: ResultManifestV2): void {
  const issues = checkManifestV2ProvenanceInvariants(m);
  if (issues.length > 0) {
    throw new ServiceError("INVALID_REQUEST", "ResultManifest v2 provenance mismatch: " + issues.join("; "), {
      issues,
    });
  }
}

export const resultManifestV2Schema = z
  .object({
    schema: z.literal(2),
    attempt: z.object({
      attemptId: z.string().trim().min(1).max(256),
      inputRevision: sha256Schema,
      source: sha256Schema,
      environment: sha256Schema,
    }),
    bindingId: bindingIdSchema,
    domain: z.enum(["physics", "engineering", "mathematics", "cs_ml", "general"]).optional(),
    sourceDigest: sha256Schema,
    environmentDigest: sha256Schema,
    inputDigests: z.record(z.string(), sha256Schema),
    artifacts: z.array(typedArtifactRefSchema).min(1),
    primaryArtifactId: idText,
    checks: z.array(resultManifestV2CheckSchema),
    reproducibility: reproducibilitySpecSchema,
    execution: executionSpecSchema.optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((m, ctx) => {
    const issues = checkManifestV2ProvenanceInvariants(m as ResultManifestV2);
    if (
      m.reproducibility.criterion === "unavailable"
        ? !m.metadata?.originalManifest || m.execution
        : !m.execution || !m.reproducibility.conditions.length
    )
      issues.push("Invalid reproduction metadata");
    if (m.artifacts.some(a => a.artifactId === m.primaryArtifactId && a.packaged === false))
      issues.push("Primary artifact must be packaged");
    const ids = new Set(m.artifacts.map(a => a.artifactId));
    if (
      ids.size !== m.artifacts.length ||
      !ids.has(m.primaryArtifactId) ||
      m.artifacts.some(a => a.role === "primary" && a.artifactId !== m.primaryArtifactId) ||
      m.checks.some(c => c.artifactId && !ids.has(c.artifactId))
    )
      issues.push("Invalid artifact references");
    for (const msg of issues) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: msg,
      });
    }
  });
