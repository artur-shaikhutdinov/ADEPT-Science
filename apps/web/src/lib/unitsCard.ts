import type { UnitsCheckResult } from "../../../../packages/contracts/src/browser.ts";
import type { MessageKey } from "../i18n/index.ts";

/** The text of the card of a unit check of the oscillator: what the worker has found, or why the check failed. */
export function unitsCardText(units: UnitsCheckResult): { key: MessageKey; params: Record<string, string> } {
  // As code: the chat reads Markdown, and Pint writes powers as `meter ** 0.5`.
  if (!units.passed)
    return { key: "center.unitsFailed", params: { error: units.error ? "`" + units.error + "`" : "—" } };
  return {
    key: "center.unitsPassed",
    params: {
      period: units.period?.toFixed(6) ?? "—",
      periodUnit: units.periodUnit ?? "",
      dimension: units.periodDimensionality ?? "—",
      trajectoryUnit: units.trajectoryUnit ?? "—",
      expectedUnit: units.expectedLengthUnit ?? "—",
    },
  };
}
