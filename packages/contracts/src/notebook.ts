import { notebookPlotly } from "./notebook-plotly.ts";
import { scientificPlotSchema } from "./results.ts";
import { z } from "zod";

const profileId = z.union([z.uuid(), z.literal("initial")]);
const checksum = z.string().regex(/^[a-f0-9]{64}$/);
export const environmentCommand = z.strictObject({
  engine: z.enum(["r", "julia", "python", "lean4"]),
  operationId: z.uuid(),
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("mathlib"), planDigest: checksum.optional() }),
    z.strictObject({
      kind: z.literal("renv"),
      file: z.string().min(1).max(8192).optional(),
      compilers: z.boolean().optional(),
    }),
    z.strictObject({ kind: z.literal("source"), directory: z.string().min(1).max(8192).optional() }),
    z.strictObject({ kind: z.literal("build"), planDigest: checksum }),
    z.strictObject({ kind: z.literal("versions") }),
    z.strictObject({ kind: z.literal("plan"), compilers: z.boolean().optional() }),
    z.strictObject({ kind: z.literal("resolve"), planDigest: checksum }),
    z.strictObject({ kind: z.literal("install"), planDigest: checksum }),
    z.strictObject({ kind: z.literal("diff"), id: profileId }),
    z.strictObject({ kind: z.literal("activate"), id: profileId, reviewDigest: checksum }),
    z.strictObject({ kind: z.literal("cancel") }),
  ]),
});
export type EnvironmentCommand = z.infer<typeof environmentCommand>;
export type EnvironmentReply =
  | {
      kind: "source";
      planDigest: string;
      name: string;
      version: string;
      runtime: string;
      profileDigest: string;
      mode?: "pure" | "native";
      compiler?: string;
      inventory: { file: string; sha256: string }[];
    }
  | { kind: "versions"; items: { id: string; active: boolean; version?: string; planDigest?: string }[] }
  | {
      kind: "plan";
      mathlib?: true;
      resolveOnly?: true;
      planDigest: string;
      platform: string;
      packages: string[];
      bytes?: number;
      archive?: string;
      sources: string[];
      estimatedBytes: number;
      availableBytes: number;
    }
  | { kind: "diff"; id: string; reviewDigest: string; added: string[]; removed: string[]; version: string }
  | { kind: "activated" | "cancelled" | "cached" };
const multiline = z.union([z.string(), z.array(z.string())]);
const metadata = z.record(z.string(), z.unknown());
const cell = z.object({
  id: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/)
    .optional(),
  cell_type: z.string().min(1),
  metadata,
  source: multiline,
  outputs: z
    .array(
      z.object({
        output_type: z.string(),
        ename: z.unknown().optional(),
        evalue: z.unknown().optional(),
        text: z.unknown().optional(),
        data: z.unknown().optional(),
      }),
    )
    .optional(),
});
const notebook = z.object({
  nbformat: z.literal(4),
  nbformat_minor: z.number().int().nonnegative(),
  cells: z.array(cell),
  metadata,
});
function text(value: unknown) {
  const result = multiline.safeParse(value);
  return result.success ? (typeof result.data === "string" ? result.data : result.data.join("")) : undefined;
}

// Never pass an imported MIME bundle or notebook metadata to a renderer as trusted content.
export function inspectNotebook(bytes: Uint8Array) {
  const original = new Uint8Array(bytes);
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(original);
  const document = notebook.parse(JSON.parse(raw));
  const ids = new Set<string>();
  const cells = document.cells.map((entry, index) => {
    if (entry.id && ids.has(entry.id)) throw new Error("Duplicate notebook cell ID");
    if (entry.id) ids.add(entry.id);
    return {
      index,
      id: entry.id,
      kind: entry.cell_type,
      source: text(entry.source)!,
      provenance: "unknown" as const,
      plots: (entry.outputs ?? []).flatMap((output, position) => {
        if (output.output_type !== "display_data" && output.output_type !== "execute_result") return [];
        const bundle = metadata.safeParse(output.data).data;
        const plot = scientificPlotSchema.safeParse(bundle?.["application/vnd.adept.plot+json"]).data;
        if (plot) return [{ plot, position }];
        const scatter = notebookPlotly(bundle?.["application/vnd.plotly.v1+json"]);
        return scatter ? [{ position, ...scatter }] : [];
      }),
      outputs: (entry.outputs ?? []).map(output => {
        if (output.output_type === "error" && typeof output.ename === "string" && typeof output.evalue === "string")
          return output.ename + ": " + output.evalue;
        if (output.output_type === "stream") return text(output.text);
        if (output.output_type === "display_data" || output.output_type === "execute_result") {
          const data = metadata.safeParse(output.data);
          if (data.success) return text(data.data["text/plain"]);
        }
        return undefined;
      }),
    };
  });
  return { cells, exportOriginal: () => original.slice() };
}

export const notebookLimit = 16 * 1024 * 1024;
export const notebookChunk = 512 * 1024;
export const snapshotName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^\\/:\x00-\x1f]+$/);
// Only named controls with a portable, literal Python value can become
// parameter cells. Kernel-supplied strings are never interpolated as code.
const controlBase = z.strictObject({
  variable: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
  description: z.string().max(128),
});
const optionValue = z.union([z.string().max(256), z.number().finite(), z.boolean()]);
export const widgetControl = z
  .discriminatedUnion("kind", [
    controlBase.extend({ kind: z.enum(["Checkbox", "ToggleButton"]), value: z.boolean() }),
    controlBase.extend({
      kind: z.enum(["IntSlider", "FloatSlider", "BoundedIntText", "BoundedFloatText"]),
      min: z.number().finite(),
      max: z.number().finite(),
      step: z.number().finite().positive(),
      value: z.number().finite(),
    }),
    controlBase.extend({ kind: z.literal("IntText"), value: z.number().int().refine(Number.isSafeInteger) }),
    controlBase.extend({ kind: z.literal("FloatText"), value: z.number().finite() }),
    controlBase.extend({
      kind: z.enum(["Dropdown", "RadioButtons", "Select"]),
      options: z.array(optionValue).min(1).max(256),
      value: optionValue,
    }),
    controlBase.extend({ kind: z.literal("Text"), value: z.string().max(1024) }),
  ])
  .refine(w => {
    if ("options" in w) return w.options.includes(w.value);
    if ("min" in w) {
      return (
        w.min <= w.value &&
        w.value <= w.max &&
        (w.kind === "FloatSlider" ||
          w.kind === "BoundedFloatText" ||
          [w.min, w.max, w.value, w.step].every(Number.isSafeInteger))
      );
    }
    return true;
  });
export type WidgetControl = z.infer<typeof widgetControl>;
export const parameterSetting = z.strictObject({ position: z.number().int().nonnegative(), widget: widgetControl });
export const notebookVersionSchema = z.strictObject({
  capturedRunId: z.uuid().optional(),
  snapshotName: snapshotName.optional(),
  parameterOrigin: parameterSetting
    .extend({ runId: z.uuid(), profileDigest: z.string().regex(/^[a-f0-9]{64}$/) })
    .optional(),
  notebookId: z.uuid(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .regex(/^[^\\/:\x00-\x1f]+$/),
  revision: z.number().int().positive(),
  previous: z.uuid().nullable(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().positive().max(notebookLimit),
  cells: z.number().int().nonnegative(),
});
export type NotebookVersion = z.infer<typeof notebookVersionSchema> & { eventId: string };
export const notebookSaveSchema = notebookVersionSchema.pick({
  notebookId: true,
  name: true,
  previous: true,
  digest: true,
  size: true,
});
export type NotebookSave = z.infer<typeof notebookSaveSchema>;

// Edit only explicitly changed source fields. Retain unknown MIME bundles and
// vendor metadata verbatim in the data model. Old outputs belong to the old code.
export function editNotebook(
  original: Uint8Array,
  edits: ReadonlyMap<number, string>,
  added: readonly { kind: "code" | "raw" | "markdown"; id: string; source: string }[],
) {
  const doc = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(original));
  let changed = false;
  for (const [index, source] of edits) {
    const c = doc.cells[index];
    if (!c || !["code", "raw", "markdown"].includes(c.cell_type)) throw Error("Unknown cell");
    if (text(c.source) === source) continue;
    changed = true;
    c.source = source;
    if (c.cell_type === "code") {
      c.outputs = [];
      c.execution_count = null;
      delete c.metadata.trusted;
      delete c.metadata.execution;
    }
  }
  if (!changed && !added.length) return original.slice();
  delete doc.metadata.adept_run;
  for (const { kind, id, source } of added)
    doc.cells.push({
      cell_type: kind,
      ...(doc.nbformat_minor >= 5 ? { id } : {}),
      source,
      metadata: {},
      ...(kind === "code" ? { execution_count: null, outputs: [] } : {}),
    });
  const result = new TextEncoder().encode(JSON.stringify(doc, null, 1) + "\n");
  if (result.length > notebookLimit) throw Error("Notebook too large");
  inspectNotebook(result);
  return result;
}

export function parameterSource(control: WidgetControl) {
  const w = widgetControl.parse(control);
  const literal =
    typeof w.value === "boolean"
      ? w.value
        ? "True"
        : "False"
      : typeof w.value === "string"
        ? JSON.stringify(w.value)
            .replace(/\u2028/g, "\\u2028")
            .replace(/\u2029/g, "\\u2029")
        : String(w.value);
  return w.variable + ".value = " + literal;
}
export function insertParameter(original: Uint8Array, after: number, control: WidgetControl, id: string) {
  const doc = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(original));
  if (!Number.isSafeInteger(after) || doc.cells[after]?.cell_type !== "code") throw Error("Invalid widget position");
  doc.cells.splice(after + 1, 0, {
    cell_type: "code",
    ...(doc.nbformat_minor >= 5 ? { id } : {}),
    metadata: { tags: ["parameters"] },
    source: parameterSource(control),
    execution_count: null,
    outputs: [],
  });
  for (const c of doc.cells)
    if (c.cell_type === "code") {
      c.execution_count = null;
      c.outputs = [];
      delete c.metadata.trusted;
      delete c.metadata.execution;
    }
  delete doc.metadata.widgets;
  delete doc.metadata.adept_run;
  const bytes = new TextEncoder().encode(JSON.stringify(doc));
  if (bytes.length > notebookLimit) throw Error("Notebook too large");
  inspectNotebook(bytes);
  return bytes;
}
export type NotebookEnvironment = {
  engine: "python" | "lean4" | "julia" | "r";
  version: string;
  packages: string[];
} & (
  | {
      state: "installed";
      profileDigest: string;
      executableDigest: string;
      planDigest?: string;
      mathlibCached?: boolean;
    }
  | { state: "missing" | "invalid" }
);
export type KernelSession = {
  kernelInstanceId: string;
  lastRun: string;
  notebookId: string;
  engine: string;
  profileDigest: string;
};
export const batchSchema = z.strictObject({
  live: z.strictObject({ after: z.uuid().nullable(), control: widgetControl.optional() }).optional(),
  engine: z.enum(["python", "lean4", "julia", "r"]).optional(),
  mathlib: z.boolean().optional(),
  profileDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  versionId: z.uuid(),
  positions: z
    .array(z.number().int().nonnegative())
    .min(1)
    .max(1024)
    .refine(a => a.every((n, i) => !i || n > a[i - 1])),
});
export type NotebookBatch = z.infer<typeof batchSchema>;
const kernelFault = z.enum([
  "kernelTimeout",
  "kernelLimit",
  "kernelExit",
  "kernelSandbox",
  "kernelProfile",
  "kernelReply",
  "kernelFailure",
]);
export const kernelExitSchema = z.strictObject({
  fault: kernelFault.optional(),
  runId: z.uuid(),
  outcome: z.enum(["completed", "failed", "cancelled", "interrupted"]),
  reportDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export const snapshotCheck = z.enum(["differentEnvironment", "incomplete", "changedOutputs", "sameOutputs"]);
export const snapshotDifferences = z
  .array(
    z.strictObject({
      position: z.number().int().nonnegative(),
      field: z.enum(["outputs", "controls"]),
      before: z.string().regex(/^[0-9a-f]{64}$/),
      after: z.string().regex(/^[0-9a-f]{64}$/),
    }),
  )
  .max(2048);
export type KernelProgress = { phase: "staging"; files: number } | { phase: "executing" | "cleaning" };
export type NotebookRun = NotebookBatch & {
  progress?: KernelProgress;
  fault?: z.infer<typeof kernelFault>;
  runId: string;
  outcome: "running" | z.infer<typeof kernelExitSchema>["outcome"];
  reportDigest?: string;
  output?: string;
  staleInputs?: number[];
  snapshotDifferences?: z.infer<typeof snapshotDifferences>;
  snapshotCheck?: z.infer<typeof snapshotCheck>;
  controls?: { position: number; widget: WidgetControl }[];
};
