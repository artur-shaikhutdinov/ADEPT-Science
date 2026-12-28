import {
  deduplicateScientificChecks,
  type DecisionHistoryEntry,
  type DecisionStatus,
  type Receipt,
  type ReviewObjection,
} from "../../../../packages/contracts/src/browser.ts";
import { openDecisions } from "./reviewDecision.ts";

export type CheckLike = {
  name: string;
  engine?: string;
  criterion?: string;
  observed?: number | string | null;
  expected?: number | string | null;
  tolerance?: number;
  unit?: string;
  passed: boolean;
  blocking?: boolean;
};

export type AttemptSummaryLike = {
  id: string;
  execution?: string;
  freshness?: string;
  review?: string | null;
  receipt?: Receipt | null;
  decisionHistory?: DecisionHistoryEntry[];
  published?: boolean;
  primaryValue?: number | null;
  primaryUnit?: string | null;
  artifactDigest?: string;
  checks?: CheckLike[];
  verifications?: CheckLike[];
};

export type VerificationSummary = {
  status: "passed" | "failed" | "incomplete" | "no_data";
  passedCount: number;
  totalCount: number;
  failedNames: string[];
  checks: CheckLike[];
};

export type DerivedScientificStatuses = {
  attemptId: string;
  execution: "complete" | "incomplete" | "failed";
  freshness: "current" | "stale" | "unknown";
  verification: VerificationSummary;
  decision: {
    status: "pending" | "accepted" | "rejected";
    /** What the user can do now, whatever the checks say. */
    open: DecisionStatus[];
    /** Pending again, since the last decision was withdrawn (#110). */
    withdrawn: boolean;
    actor?: string | null;
    seq?: number;
    reason?: string;
  };
  publication: {
    status: "published" | "unbound";
    bindingId?: string;
  };
  openBlockingObjections: ReviewObjection[];
  canAccept: boolean;
  acceptBlockers: string[];
  eligibleForQuantitativeComparison: boolean;
};

/**
 * Deduplicates checks across manifest.checks and extra verifications by (name, engine)
 * so identical checks are never double-counted.
 */
export function deduplicateChecks(
  manifestChecks?: CheckLike[] | null,
  extraVerifications?: CheckLike[] | null,
): CheckLike[] {
  return deduplicateScientificChecks(manifestChecks, extraVerifications);
}

/**
 * Computes the 4 independent scientific statuses (Freshness, Verification, Human Decision,
 * Publication) separately from execution completion status, plus explicit acceptance blockers.
 */
export function deriveScientificStatuses(
  attempt: AttemptSummaryLike,
  objections: ReviewObjection[],
  bindingId = "oscillator.period",
): DerivedScientificStatuses {
  const execRaw = (attempt.execution ?? "").toLowerCase();
  const execution: "complete" | "incomplete" | "failed" =
    execRaw === "complete"
      ? "complete"
      : execRaw === "failed" || execRaw === "error" || execRaw === "killed"
        ? "failed"
        : "incomplete";

  const freshRaw = (attempt.freshness ?? "").toLowerCase();
  const freshness: "current" | "stale" | "unknown" =
    freshRaw === "current" ? "current" : freshRaw === "stale" ? "stale" : "unknown";

  const checks = deduplicateChecks(attempt.checks, attempt.verifications);
  const passedCount = checks.filter(c => c.passed).length;
  const failedNames = checks.filter(c => !c.passed).map(c => c.name);
  let verStatus: VerificationSummary["status"];
  if (execution !== "complete") {
    verStatus = "incomplete";
  } else if (checks.length === 0) {
    verStatus = "no_data";
  } else if (failedNames.length > 0) {
    verStatus = "failed";
  } else {
    verStatus = "passed";
  }

  const revRaw = (attempt.review ?? "").toLowerCase();
  const decStatus: "pending" | "accepted" | "rejected" =
    revRaw === "accepted" ? "accepted" : revRaw === "rejected" ? "rejected" : "pending";

  const open = openDecisions(attempt);

  const openBlockingObjections = objections.filter(
    o => o.targetAttempt === attempt.id && o.severity === "blocking" && o.status === "open",
  );

  const acceptBlockers: string[] = [];
  if (execution !== "complete") acceptBlockers.push("incomplete_execution");
  if (freshness === "stale") acceptBlockers.push("stale");
  else if (freshness === "unknown") acceptBlockers.push("unknown_freshness");
  if (verStatus === "failed") acceptBlockers.push("failed_checks");
  else if (verStatus === "incomplete" || verStatus === "no_data") acceptBlockers.push("checks_incomplete");
  if (openBlockingObjections.length > 0) acceptBlockers.push("open_blocking_objections");
  if (decStatus !== "pending" && !open.includes("Accepted")) acceptBlockers.push("already_decided");

  const canAccept = acceptBlockers.length === 0;
  const eligibleForQuantitativeComparison =
    execution === "complete" && verStatus === "passed" && attempt.primaryValue != null;

  return {
    attemptId: attempt.id,
    execution,
    freshness,
    verification: {
      status: verStatus,
      passedCount,
      totalCount: checks.length,
      failedNames,
      checks,
    },
    decision: {
      status: decStatus,
      open,
      withdrawn: attempt.review === "Withdrawn",
      actor: attempt.receipt?.actor ?? null,
      seq: attempt.receipt?.seq,
      reason: attempt.receipt?.reason,
    },
    publication: {
      status: attempt.published ? "published" : "unbound",
      ...(attempt.published ? { bindingId } : {}),
    },
    openBlockingObjections,
    canAccept,
    acceptBlockers,
    eligibleForQuantitativeComparison,
  };
}

export type AlignedCheckRow = {
  key: string;
  name: string;
  engine: string;
  left?: CheckLike;
  right?: CheckLike;
  leftToleranceText: string;
  rightToleranceText: string;
  tolerancesDiffer: boolean;
};

function formatCheckTolerance(c?: CheckLike): string {
  if (!c) return "—";
  if (c.tolerance !== undefined) {
    return `±${c.tolerance}${c.unit ? ` ${c.unit}` : ""}`;
  }
  return c.criterion ?? "—";
}

/**
 * Aligns checks from two attempts by stable identity (name, engine, criterion) + occurrence index
 * so independent checks sharing the same name are NEVER dropped, and distinct tolerances for A vs B
 * are preserved explicitly.
 */
export function alignChecksForComparison(
  leftChecks: readonly CheckLike[],
  rightChecks: readonly CheckLike[],
): AlignedCheckRow[] {
  const indexSide = (list: readonly CheckLike[]) => {
    const counts = new Map<string, number>();
    const map = new Map<string, { check: CheckLike; baseKey: string }>();
    const order: string[] = [];
    for (const c of list) {
      if (!c || !c.name) continue;
      const baseKey = `${c.name.trim().toLowerCase()}::${(c.engine || "manifest").trim().toLowerCase()}::${(c.criterion || "").trim().toLowerCase()}`;
      const occ = counts.get(baseKey) ?? 0;
      counts.set(baseKey, occ + 1);
      const key = `${baseKey}#${occ}`;
      map.set(key, { check: c, baseKey });
      order.push(key);
    }
    return { map, order };
  };

  const L = indexSide(leftChecks);
  const R = indexSide(rightChecks);
  const allKeys: string[] = [];
  const seen = new Set<string>();
  for (const k of [...L.order, ...R.order]) {
    if (!seen.has(k)) {
      seen.add(k);
      allKeys.push(k);
    }
  }

  return allKeys.map(key => {
    const left = L.map.get(key)?.check;
    const right = R.map.get(key)?.check;
    const ref = left ?? right!;
    const leftToleranceText = formatCheckTolerance(left);
    const rightToleranceText = formatCheckTolerance(right);
    const tolerancesDiffer = Boolean(left && right && leftToleranceText !== rightToleranceText);
    return {
      key,
      name: ref.name,
      engine: ref.engine || "",
      left,
      right,
      leftToleranceText,
      rightToleranceText,
      tolerancesDiffer,
    };
  });
}
