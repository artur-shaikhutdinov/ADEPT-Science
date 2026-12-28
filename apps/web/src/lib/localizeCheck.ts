import type { Translate } from "../i18n/index.ts";

const CHECK_NAME_KEYS = new Map<string, Parameters<Translate>[0]>([
  ["cas residual", "check.name.casResidual"],
  ["pint si units", "check.name.pintSiUnits"],
  ["scipy trajectory", "check.name.scipyTrajectory"],
  ["rank", "check.name.rank"],
  ["units", "check.name.units"],
  ["teaching fixture", "check.name.teachingFixture"],
]);

const CHECK_CRITERION_KEYS = new Map<string, Parameters<Translate>[0]>([
  ["positive degrees of freedom, finite covariance", "check.criterion.rank"],
  ["pint parsing and sigma compatibility", "check.criterion.units"],
  ["example complete, no declared proof blockers", "check.criterion.teachingFixture"],
  ["t = 2*pi*sqrt(m/k) in [s] and displacement in [m] (scalefactor == 1)", "check.criterion.pintSiUnits"],
]);

/** Localizes well-known built-in check names while preserving custom/agent-authored check names verbatim. */
export function localizeCheckName(t: Translate, name: string): string {
  const key = CHECK_NAME_KEYS.get(name.trim().toLowerCase());
  return key ? t(key) : name;
}

/** Localizes well-known built-in check criteria while preserving custom formulas and criteria verbatim. */
export function localizeCheckCriterion(t: Translate, criterion?: string | null): string {
  if (!criterion) return "";
  const trimmed = criterion.trim();
  const key = CHECK_CRITERION_KEYS.get(trimmed.toLowerCase());
  if (key) return t(key);
  const maxErr = /^maximum absolute error <= (.+)$/i.exec(trimmed);
  if (maxErr) return t("check.criterion.maxAbsError", { limit: maxErr[1] });
  return criterion;
}
