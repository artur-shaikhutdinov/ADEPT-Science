import { z } from "zod";
import {
  scientificTableSchema,
  type CalibrationReport,
  type DataOperation,
  type DatasetColumn,
  type DatasetDescriptor,
  type PlotQueryResult,
  type ReproducibilityVerification,
  type TablePage,
  type TableStatistics,
  type TypedArtifactRef,
} from "../browser.ts";
import {
  returns,
  optional,
  text,
  notAnObject,
  requiredText,
  numeric,
  requiredTextOrNumber,
  projectId,
  requestId,
  flag,
  resourceRef,
  operation,
  cancelOperation,
  outputFile,
} from "./shared.ts";

/** The units of the axes of a plot. A client may send the whole axes. */
const axisPair = (name: string) => {
  const axis = (id: string) =>
    z.object({ unit: requiredTextOrNumber(`unit of ${name}.${id}`) }, { error: `${name}.${id} must be an object` });
  return z.object({ xAxis: axis("xAxis"), yAxis: axis("yAxis") }, { error: `${name} must be an object` });
};

const names = (name: string) =>
  optional(z.array(text(`An entry of ${name}`), { error: `${name} must be a list of strings` }));

const tableSource = resourceRef("source", {
  attemptId: optional(z.union([z.string(), z.number()], { error: "attemptId must be a string" })),
});

const filterOperators = ["=", "!=", ">", ">=", "<", "<=", "null", "present"] as const;
/** One condition for the rows of a table. */
const tableFilter = z
  .strictObject(
    {
      id: text("id of a filter"),
      op: z.enum(filterOperators, { error: `op of a filter must be one of: ${filterOperators.join(" ")}` }),
      /** Not used by "null" and "present". */
      value: optional(
        z.union([z.string(), z.number(), z.boolean()], {
          error: "value of a filter must be a string, a number or a boolean",
        }),
      ),
    },
    { error: notAnObject("Each filter must be an object") },
  )
  .refine(filter => ["null", "present"].includes(filter.op) || filter.value != null, {
    error: "value of a filter is required",
  });

/**
 * Which rows of a table, and what the window keeps with it: the window sends its whole view with every request, so each
 * method takes the fields of the others. All of them refuse a field that is not here: with a misspelled `filters` they
 * would answer for all rows.
 */
const tableView = {
  projectId,
  source: tableSource,
  search: optional(text("search")),
  /** Null is refused, here and in `sort`: the worker has never taken it. */
  filters: z.array(tableFilter, { error: "filters must be a list" }).optional(),
  /** One of the filters is enough. */
  any: flag("any"),
  sort: z
    .array(
      z.strictObject(
        { id: text("id of an entry of sort"), desc: flag("desc") },
        { error: notAnObject("Each entry of sort must be an object") },
      ),
      { error: "sort must be a list" },
    )
    .optional(),
  offset: numeric("offset").optional(),
  /** Columns. Empty means none. */
  x: optional(text("x")),
  y: optional(text("y")),
  sigma: optional(text("sigma")),
  low: optional(text("low")),
  high: optional(text("high")),
  /** All points in the order of the rows, not a selection by `x`. */
  original: flag("original"),
  model: optional(text("model")),
  /** False: a text may start a formula in a spreadsheet. Null is refused: it counted as false. */
  safe: z.boolean({ error: "safe must be a boolean" }).optional(),
  bom: flag("bom"),
  /** Names the operation for `data.operation.cancel`. The client picks a new one for each request. */
  operationKey: optional(text("operationKey")),
  // Only for the window: no method reads them.
  hidden: z.unknown().optional(),
  more: z.unknown().optional(),
  full: z.unknown().optional(),
  sep: z.unknown().optional(),
};
/** Empty means all columns. */
const tableColumnNames = names("columns");
const xRange = optional(
  z.tuple([numeric("An end of xRange"), numeric("An end of xRange")], { error: "xRange must be two numbers" }),
);
const rowNumber = z.number({ error: "An end of rowRange must be a number" });
/** `ys` are the lines. Empty means only `y`. */
const plotView = { ...tableView, x: requiredText("x"), y: requiredText("y"), ys: names("ys"), xRange };
const tableModels = ["linear", "quadratic", "power", "exponential"] as const;
const fitView = {
  ...tableView,
  x: requiredText("x"),
  y: requiredText("y"),
  model: z.enum(tableModels, { error: `model must be one of: ${tableModels.join(", ")}` }),
};
const readsTable = ["PROJECT_NOT_OPEN", "EXTERNAL_DATA_MISSING", "CORRUPT_STORE"] as const;

/**
 * How a file is read. A dataset keeps this as it is, and its `schemaDigest` stands for it. A field that is not here is
 * refused: the file would be read with the default.
 */
const tableOptions = z.strictObject(
  {
    /** "tsv" and "json", or anything else for CSV: the window sends the ending of the file. */
    format: text("format"),
    /** Empty means the one of the format. */
    separator: optional(text("separator")),
    encoding: z.enum(["utf8", "cp1251"], { error: "encoding must be utf8 or cp1251" }).optional(),
    /** Null is refused: it counted as false. */
    header: z.boolean({ error: "header must be a boolean" }).optional(),
    decimal: z.enum([".", ","], { error: "decimal must be a point or a comma" }).optional(),
    /** The texts that stand for no value. */
    missing: z.array(text("An entry of missing"), { error: "missing must be a list of strings" }).optional(),
  },
  { error: notAnObject("options must be an object") },
);
/** The columns of a new dataset. The message says which field of which column is wrong. */
const tableColumns = z.custom<DatasetColumn[]>().superRefine((value, ctx) => {
  for (const { message, path } of scientificTableSchema.shape.columns.safeParse(value).error?.issues ?? []) {
    ctx.addIssue({ code: "custom", message: `${["columns", ...path].join(".")}: ${message}` });
  }
});
/** The token of an import. An unknown one has an answer of its own. */
const uploadToken = text("token");

/** A table that a data method reads: a dataset revision, or a table artifact of a run. */
export type TableSource =
  | (DatasetDescriptor & { blocks?: undefined })
  | (Extract<TypedArtifactRef, { kind: "table" }> & {
      packaged: true;
      options: { format: string };
      datasetId?: undefined;
      revision?: undefined;
      schemaDigest?: undefined;
    });

export const dataMethods = {
  "dataset.list": returns<DatasetDescriptor[]>()({ params: z.object({ projectId }), errors: ["PROJECT_NOT_OPEN"] }),
  /** The revisions of a dataset; an unknown one has none. */
  "dataset.history": returns<DatasetDescriptor[]>()({
    params: z.object({ projectId, datasetId: text("datasetId") }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "dataset.get": returns<TableSource>()({
    params: z.object({ projectId, source: tableSource }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "table.describe": returns<TableSource>()({
    params: z.object({ projectId, source: tableSource }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "dataset.verify": returns<{ ok: true }>()({
    params: z.object({ projectId, source: tableSource }),
    errors: [...readsTable],
  }),
  /** Says where the file of a dataset is now that is not in the project. */
  "dataset.relink": returns<true>()({
    localOnly: "Cannot relink: local only",
    params: z.object({ projectId, source: tableSource, file: requiredText("file") }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "dataset.import.begin": returns<{ token: string }>()({
    params: z.object({
      projectId,
      /** A file of this computer, which only a local client may name. Empty: the client sends the file in parts. */
      file: optional(text("file")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "dataset.import.append": returns<true>()({
    params: z.object({
      projectId,
      token: uploadToken,
      /** How much the host has already. */
      offset: z.number({ error: "offset must be a number" }),
      /** Base64 with its padding, and without line breaks. */
      data: text("data"),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "dataset.import.preview": returns<{ columns: DatasetColumn[]; rows: unknown[][] }>()({
    params: z.object({ projectId, token: uploadToken, options: tableOptions }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Refuses unknown fields: the journal would keep the default for good, for example a copy instead of a link. */
  "dataset.import.commit": returns<DatasetDescriptor>()({
    params: z.strictObject({
      projectId,
      requestId,
      token: uploadToken,
      options: tableOptions,
      columns: tableColumns,
      /** False: the project keeps no copy of the file, which must be on this computer. */
      packaged: flag("packaged"),
      /** Empty: a new dataset. Otherwise a new revision, and `expectedRevision` is the last one that the client knows. */
      datasetId: optional(text("datasetId")),
      expectedRevision: optional(z.number({ error: "expectedRevision must be a number" })),
      label: optional(text("label")),
      origin: optional(text("origin")),
      author: optional(text("author")),
      method: optional(text("method")),
      license: optional(text("license")),
    }),
    errors: [...readsTable, "REQUEST_ID_REUSED", "RECOVERY_REQUIRED"],
  }),
  "dataset.import.cancel": returns<true>()({
    params: z.object({ projectId, token: uploadToken }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Which page: from `offset`, or the one that starts with the row `rowId`. */
  "table.query": returns<TablePage>()({
    params: z.strictObject({
      ...tableView,
      columns: tableColumnNames,
      /** 0 and null mean none: the window sends null for a text that is no number. */
      rowId: optional(numeric("rowId")),
    }),
    errors: [...readsTable],
  }),
  "table.statistics": returns<TableStatistics>()({
    params: z.strictObject({ ...tableView, columns: tableColumnNames }),
    errors: [...readsTable],
  }),
  /** A selection of the points if there are many. */
  "plot.query": returns<PlotQueryResult>()({ params: z.strictObject(plotView), errors: [...readsTable] }),
  /** The row next to `at`, as in `plot.query`. With `original` and `nearY` next to both, measured in spans. */
  "plot.nearest": returns<TablePage["rows"][number] | null>()({
    params: z.strictObject({
      ...plotView,
      at: numeric("at"),
      /** The line that is meant. Empty means `y`. */
      pickY: optional(text("pickY")),
      nearY: optional(numeric("nearY")),
      spanX: optional(numeric("spanX")),
      spanY: optional(numeric("spanY")),
    }),
    errors: [...readsTable],
  }),
  /** The units of the axes of two plots: how to get from `right` to `left`, for x and y. Null if they do not fit. */
  "plot.convertAxes": returns<{ offset: number; scale: number }[] | null>()({
    params: z.object({ left: axisPair("left"), right: axisPair("right") }),
    errors: [],
  }),
  /** How many rows a calibration would use. */
  "calibration.preview": returns<{ total: number; valid: number; excluded: number }>()({
    params: z.strictObject(fitView),
    errors: [...readsTable],
  }),
  /** A repeat with the same `requestId` gets the first answer. The answer to a rerun is its record. */
  "science.calibration.run": returns<{ attemptId: string; report: CalibrationReport } | ReproducibilityVerification>()({
    params: z.strictObject({
      ...fitView,
      requestId,
      /** Empty: the host names it after the request. */
      attemptId: optional(text("attemptId")),
      /** Fits block by block, as it does for a large table. */
      block: flag("block"),
      /** An attempt to calculate again. The other fields must be exactly its recorded inputs. */
      rerun: optional(text("rerun")),
    }),
    errors: [...readsTable, "REQUEST_ID_REUSED", "ATTEMPT_UNCERTAIN", "RECOVERY_REQUIRED"],
  }),
  /** Writes the selected rows and a file with their provenance, which has the query as it was sent. */
  "data.export": returns<{ rows: number } | { digest: string }>()({
    localOnly: "Local output required",
    params: z.strictObject({
      ...tableView,
      dest: outputFile,
      columns: tableColumnNames,
      separator: text("separator").optional(),
      xRange,
      /** The first and the last row of the selection. */
      rowRange: optional(z.tuple([rowNumber, rowNumber], { error: "rowRange must be two numbers" })),
      /** The file of the dataset as it is, whatever the other fields say. */
      rawBytes: flag("rawBytes"),
    }),
    errors: [...readsTable],
  }),
  "data.operation.get": returns<DataOperation>()({ params: z.object(operation), errors: ["PROJECT_NOT_OPEN"] }),
  "data.operation.cancel": cancelOperation,
};
