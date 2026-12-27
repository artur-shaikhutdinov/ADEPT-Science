import type { ScientificTablePayload } from "./results.ts";

export type DatasetColumn = ScientificTablePayload["columns"][number];
export type DatasetRevision = {
  datasetId: string;
  revision: number;
  digest: string;
  schemaDigest: string;
  columns: DatasetColumn[];
  rowCount: number;
  bytes: number;
  packaged: boolean;
};
/** A dataset revision, as the journal has it. `options` and the texts are what the import sent. */
export type DatasetDescriptor = DatasetRevision & {
  label: string;
  author: string;
  source: string;
  method: string;
  license: string;
  createdAt: string;
  options: Record<string, unknown>;
  validated: boolean;
};
export type TableSourceRef =
  | Pick<DatasetRevision, "datasetId" | "revision" | "digest">
  | { attemptId: string; artifactId: string; digest: string };
export type TableQuery = {
  source: TableSourceRef;
  rowRange?: [number, number];
  xRange?: [number, number];
  offset?: number;
  columns?: string[];
  filters?: { id: string; op: string; value?: string | number }[];
  sort?: { id: string; desc: boolean }[];
  search?: string;
};
/** The first cell of a row is its number. */
export type TablePage = { offset: number; total: number; rows: ScientificTablePayload["rows"] };
/** By column. Only columns of numbers have an entry. */
export type TableStatistics = Record<string, Record<string, number | null>>;
export type PlotSpecification = TableQuery & {
  x: string;
  y: string;
  ys?: string[];
  sigma?: string;
  low?: string;
  high?: string;
};
export type PlotViewport = { x: [number, number]; y: [number, number] };
/** Each row is the number of the row and the values of `fields`. */
export type PlotQueryResult = { rows: TablePage["rows"]; fields: string[]; total: number; ranged: boolean };
export type CalibrationSpec = PlotSpecification & { model: "linear" | "quadratic" | "power" | "exponential" };
/** What a fit to a table found. */
export type CalibrationReport = {
  parameters: number[];
  covariance: number[][];
  uncertainty: number[];
  /** The rows that were fitted, of `total` selected ones. */
  n: number;
  total: number;
  dof: number;
  rmse: number;
  r2: number | null;
  /** Null without `sigma`. */
  chi2: number | null;
  reducedChi2: number | null;
  normalization: string | null;
  conditionNumber: number;
  selectionDigest: string;
  algorithm: string;
};
export type FigureExportSpec = {
  profile: "view" | "publication";
  format: "svg" | "png" | "pdf" | "csv";
  width: number;
  height: number;
  dpi: number;
};
/** The state of an operation on the tables of a project. "idle": there was none yet. */
export type DataOperation = {
  state: "idle" | "queued" | "running" | "done" | "cancelled" | "failed";
  id?: string;
  rows?: number;
};
