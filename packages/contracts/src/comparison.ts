import type { DecisionStatus, ReviewObjection } from "./review.ts";

export type ComparisonAttemptSide = {
  attemptId: string;
  bindingId: string;
  freshness: "current" | "stale" | "unknown";
  review: DecisionStatus | "pending" | null;
  published: boolean;
  eligibleForAcceptance: boolean;
  blockingReasons: string[];

  primaryValue?: number | null;
  primaryUnit?: string | null;
  primaryLabel?: string;
  manifestSchema?: 2;
  artifactDigest?: string;
  inputRevision?: string;
  sourceDigest?: string;
  environmentDigest?: string;
  checks: Array<{
    name: string;
    engine: string;
    criterion: string;
    observed: number | string;
    passed: boolean;
    blocking: boolean;
  }>;
  openObjections: ReviewObjection[];
};

// Stale results may still be compared for diagnosis. Blocking objections and
// failed checks apply equally to the compact inspector and cross-project reports.
export function comparisonBlocker(sides: readonly (ComparisonAttemptSide | null)[]) {
  if (sides.some(side => side?.openObjections.length)) return "open_blocking_objections";
  if (sides.some(side => side && (!side.checks.length || side.checks.some(c => c.blocking && !c.passed))))
    return "failed_checks";
  return undefined;
}

export type ComparisonReport = {
  projectId: string;
  bindingId: string;
  currentTarget: string;
  acceptedAttempt: string | null;
  left: ComparisonAttemptSide;
  right: ComparisonAttemptSide;

  primaryDelta?: number | null;
  primaryRatio?: number | null;
  primaryUnit?: string | null;
  unitsCompatible?: boolean;
  primaryComparison?: QuantityComparison;
  scalarDiffs?: QuantityComparison[];
  inputDiff: Array<{ key: string; left: unknown; right: unknown }>;
};
export type QuantityComparison = {
  leftId?: string;
  rightId?: string;
  reason?: string;
  convertedRight?: number;
  deltaUnit?: string;
  convertedGUM?: number;
  convertedMC?: number;
  convertedInterval?: number[];
  intervalsOverlap?: boolean;
  leftTemperature?: string;
  rightTemperature?: string;
  primary?: boolean;

  artifactId: string;
  label: string;
  leftValue: number | null;
  rightValue: number | null;
  leftUnit: string | null;
  rightUnit: string | null;
  delta: number | null;
  ratio: number | null;
  unitsCompatible: boolean;
};
