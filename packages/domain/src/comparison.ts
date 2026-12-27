import { comparisonBlocker } from "../../contracts/src/browser.ts";
import {
  normalizeResultManifest,
  ServiceError,
  type ComparisonAttemptSide,
  type ComparisonReport,
} from "../../contracts/src/index.ts";
import { combinedChecksForAttempt, evaluateCandidateEligibility } from "./review.ts";
import type { ProjectState } from "./state.ts";

function buildComparisonSide(state: ProjectState, attemptId: string): ComparisonAttemptSide {
  const job = state.jobs.get(attemptId);
  const result = state.results.get(attemptId);
  if (!job) throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown attempt: " + attemptId);
  const bId = job.bindingId;
  const binding = state.bindings.get(bId);
  const elig = evaluateCandidateEligibility(state, attemptId, bId);
  const checks = combinedChecksForAttempt(state, attemptId);
  const norm = result ? normalizeResultManifest(result, bId) : null;
  return {
    attemptId,
    bindingId: bId,
    freshness: elig.freshness,
    review: binding?.decisions[attemptId] ?? (result ? "pending" : null),
    published: binding?.accepted === attemptId,
    eligibleForAcceptance: elig.eligible,
    blockingReasons: elig.reasons,
    ...(norm
      ? {
          primaryValue: norm.primaryValue,
          primaryUnit: norm.primaryUnit,
          primaryLabel: norm.primaryLabel,
          manifestSchema: norm.schema,
          artifactDigest: norm.primaryArtifactDigest,
        }
      : {}),
    inputRevision: job.target,
    sourceDigest: job.source,
    environmentDigest: job.environment,
    checks,
    openObjections: elig.openObjections,
  };
}

export function compareAttempts(
  state: ProjectState,
  leftAttemptId: string,
  rightAttemptId: string,
  leftInput?: Record<string, unknown>,
  rightInput?: Record<string, unknown>,
): ComparisonReport {
  const left = buildComparisonSide(state, leftAttemptId);
  const right = buildComparisonSide(state, rightAttemptId);
  const bId = right.bindingId;
  const binding = state.bindings.get(bId);

  const a = state.results.get(leftAttemptId),
    b = state.results.get(rightAttemptId);
  const scalarDiffs: NonNullable<ComparisonReport["scalarDiffs"]> = [];
  const quantities = (m: typeof a) => m?.artifacts.filter(q => q.kind === "quantity") ?? [];
  const key = (m: typeof a, q: ReturnType<typeof quantities>[number]) =>
    q.semanticId
      ? "s:" + q.semanticId
      : JSON.stringify([q.bindingId ?? m!.bindingId, q.artifactId === m!.primaryArtifactId ? null : q.artifactId]);
  const la = quantities(a),
    rb = quantities(b);
  const blocked = comparisonBlocker([left, right]);
  for (const k of new Set([...la.map(q => key(a, q)), ...rb.map(q => key(b, q))])) {
    const ls = la.filter(q => key(a, q) === k),
      rs = rb.filter(q => key(b, q) === k);
    const l = ls[0],
      r = rs[0];
    const reason =
      ls.length > 1 || rs.length > 1
        ? "ambiguous"
        : !l || !r
          ? "unmatched"
          : blocked
            ? blocked
            : l.value == null || r.value == null
              ? "missing_value"
              : undefined;
    const simple =
      !reason &&
      l.unit === r.unit &&
      !l.temperatureSemantics &&
      !r.temperatureSemantics &&
      ["m", "kg", "s", "1", "Pa"].includes(l.unit);
    scalarDiffs.push({
      artifactId: (l ?? r).artifactId,
      label: (l ?? r).label,
      leftId: l?.artifactId,
      rightId: r?.artifactId,
      primary: !!l && !!r && l.artifactId === a!.primaryArtifactId && r.artifactId === b!.primaryArtifactId,
      leftValue: l?.value ?? null,
      rightValue: r?.value ?? null,
      leftUnit: l?.unit ?? null,
      rightUnit: r?.unit ?? null,
      leftTemperature: l?.temperatureSemantics,
      rightTemperature: r?.temperatureSemantics,
      delta: simple ? r.value! - l.value! : null,
      ratio: simple && l.value !== 0 ? r.value! / l.value! : null,
      unitsCompatible: simple,
      reason: reason ?? (simple ? undefined : "conversion_required"),
    });
  }
  const primaryComparison = scalarDiffs.find(s => s.primary);
  const inputDiff: Array<{ key: string; left: unknown; right: unknown }> = [];
  if (leftInput || rightInput) {
    const keys = [...new Set([...Object.keys(leftInput ?? {}), ...Object.keys(rightInput ?? {})])].sort();
    for (const key of keys) {
      const lv = leftInput?.[key];
      const rv = rightInput?.[key];
      if (JSON.stringify(lv) !== JSON.stringify(rv)) {
        inputDiff.push({ key, left: lv, right: rv });
      }
    }
  }

  return {
    projectId: state.projectId,
    bindingId: bId,
    currentTarget: binding?.target ?? state.target,
    acceptedAttempt: binding ? binding.accepted : state.accepted,
    left,
    right,
    primaryComparison,
    primaryDelta: primaryComparison?.delta ?? null,
    primaryRatio: primaryComparison?.ratio ?? null,
    primaryUnit: primaryComparison?.deltaUnit ?? primaryComparison?.leftUnit ?? null,
    unitsCompatible: primaryComparison?.unitsCompatible ?? false,
    ...(scalarDiffs.length > 0 ? { scalarDiffs } : {}),
    inputDiff,
  };
}
