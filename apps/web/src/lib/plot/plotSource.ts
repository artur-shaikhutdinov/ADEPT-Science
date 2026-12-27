type Named = { attemptId?: string | number | null; datasetId?: string | null };
/** Where the data of a plot come from. A saved figure has all of it beside it. */
export type PlotSource = {
  attemptId?: string;
  datasetId?: string;
  /** The plot of a table has the whole request here, and this is the table. */
  source?: Named;
  /** The two sides of a comparison. */
  refs?: Named[];
  warning?: string;
  A?: object;
  [more: string]: unknown;
};

/** The line under a saved figure that names its result or its dataset. */
export const sourceLine = (from: PlotSource): string => {
  const refs = from.refs ?? [from.source ?? {}];
  return from.attemptId || from.datasetId || refs.map(ref => ref.attemptId || ref.datasetId || "").join(" ↔ ");
};
