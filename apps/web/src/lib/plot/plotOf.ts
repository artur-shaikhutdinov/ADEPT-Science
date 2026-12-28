import { scientificPlotSchema, type ScientificPlotPayload } from "../../../../../packages/contracts/src/browser.ts";

/** The curves of a model as a plot. Null if the file has something else: the host does not check what is in it. */
export function plotOf(raw: string): ScientificPlotPayload | null {
  try {
    return scientificPlotSchema.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    // Not JSON.
    return null;
  }
}
