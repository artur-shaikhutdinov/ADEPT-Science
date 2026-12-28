import { Plot } from "./ScientificPlot/Plot.tsx";
import React from "react";
import { Columns2, Layers } from "lucide-react";
import {
  deduplicateScientificChecks,
  type ComparisonReport,
  scientificPlotSchema,
  type ReviewObjection,
} from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { localizeCheckName } from "../lib/localizeCheck.ts";
import type { ComparedEvidence } from "../lib/comparedResults.ts";
import {
  alignChecksForComparison,
  deriveScientificStatuses,
  type AttemptSummaryLike,
  type CheckLike,
} from "../lib/scientificStatus.ts";
import { buildOverlaySvgModel, parseOscillatorSvg } from "../lib/svgOverlay.ts";

function localizeParamLabel(locale: Locale, key: string): string {
  const map: Record<string, Parameters<typeof translate>[1]> = {
    period: "param.period",
    massKg: "param.massKg",
    stiffnessNm: "param.stiffnessNm",
    initialPositionM: "param.initialPositionM",
    initialVelocityMs: "param.initialVelocityMs",
    velocityMs: "param.velocityMs",
    damping: "param.damping",
    displacementM: "param.displacementM",
    toleranceM: "param.toleranceM",
    seedUnitError: "param.seedUnitError",
  };
  const i18nKey = map[key];
  return i18nKey ? translate(locale, i18nKey) : key;
}

function localizeFresh(locale: Locale, f: string): string {
  if (f === "current") return translate(locale, "inspector.freshnessCurrent");
  if (f === "stale") return translate(locale, "inspector.freshnessStale");
  return translate(locale, "inspector.freshnessUnknown");
}

function localizeDec(locale: Locale, d: string): string {
  if (d === "accepted") return translate(locale, "inspector.statusAccepted");
  if (d === "rejected") return translate(locale, "inspector.statusRejected");
  return translate(locale, "inspector.statusPending");
}

type Props = {
  locale: Locale;
  disabled: boolean;
  bindingId: string;
  attempts: AttemptSummaryLike[];
  objections: ReviewObjection[];
  leftAttemptId: string;
  rightAttemptId: string;
  mode: "overlay" | "side-by-side";
  comparison: ComparisonReport | null;
  leftEvidence: ComparedEvidence | null;
  rightEvidence: ComparedEvidence | null;
  onChangeLeft: (id: string) => void;
  onChangeRight: (id: string) => void;
  onChangeMode: (mode: "overlay" | "side-by-side") => void;
};

/** The curve of the data in the figure of a result, if it has one. */
function curveOf(ev: ComparedEvidence | null) {
  const series = ev?.plot?.series.find(s => s.role === "data");
  return ev?.plot && series ? { plot: ev.plot, attempt: ev.manifest.attempt, series } : null;
}

function trajectory(attemptId: string, ev: ComparedEvidence | null) {
  if (ev?.manifest?.attempt?.attemptId !== attemptId) return null;
  const plot = scientificPlotSchema.safeParse(ev.plot);
  if (plot.success) {
    const s = plot.data.series.find(s => s.role === "data");
    if (!s) return null;
    const ys = s.y.filter(y => y !== null);
    if (ys.length < s.y.length) return null;
    return {
      attemptId,
      points: s.x.map((t, i) => ({ t, x: ys[i] })),
      maxT: s.x[s.x.length - 1],
      maxAbsX: ys.reduce((m, y) => Math.max(m, Math.abs(y)), 1e-12),
      unitX: plot.data.yAxis.unit,
      unitT: plot.data.xAxis.unit,
    };
  }
  return ev.manifest.artifacts.some(a => a.kind === "figure" && a.origin === "historical")
    ? parseOscillatorSvg(attemptId, svgOf(ev))
    : null;
}

const svgOf = (ev: ComparedEvidence | null) => (typeof ev?.svg === "string" ? ev.svg : null);

export function ComparisonPanel(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate(props.locale, k, v);

  const statuses = React.useMemo(
    () =>
      props.attempts.map(a => ({
        attempt: a,
        derived: deriveScientificStatuses(a, props.objections, props.bindingId),
      })),
    [props.attempts, props.objections, props.bindingId],
  );
  const validAttempts = statuses.filter(s => s.derived.eligibleForQuantitativeComparison);
  const excludedAttempts = statuses.filter(s => !s.derived.eligibleForQuantitativeComparison);

  const leftParsed = React.useMemo(
    () => trajectory(props.leftAttemptId, props.leftEvidence),
    [props.leftAttemptId, props.leftEvidence],
  );
  const rightParsed = React.useMemo(
    () => trajectory(props.rightAttemptId, props.rightEvidence),
    [props.rightAttemptId, props.rightEvidence],
  );
  const overlayModel = React.useMemo(() => buildOverlaySvgModel(leftParsed, rightParsed), [leftParsed, rightParsed]);

  const leftCurve = curveOf(props.leftEvidence);
  const rightCurve = curveOf(props.rightEvidence);

  const leftEntry = validAttempts.find(s => s.attempt.id === props.leftAttemptId);
  const rightEntry = validAttempts.find(s => s.attempt.id === props.rightAttemptId);
  const leftRaw = leftEntry?.attempt;
  const rightRaw = rightEntry?.attempt;
  const leftDerived = leftEntry?.derived ?? null;
  const rightDerived = rightEntry?.derived ?? null;
  const bothDistinctValid = Boolean(leftRaw && rightRaw && props.leftAttemptId !== props.rightAttemptId);

  const leftChecks: CheckLike[] = React.useMemo(
    () =>
      deduplicateScientificChecks<CheckLike>(
        props.leftEvidence?.manifest?.checks ?? leftRaw?.checks ?? [],
        props.leftEvidence?.verifications ?? leftRaw?.verifications ?? [],
      ),
    [props.leftEvidence, leftRaw],
  );
  const rightChecks: CheckLike[] = React.useMemo(
    () =>
      deduplicateScientificChecks<CheckLike>(
        props.rightEvidence?.manifest?.checks ?? rightRaw?.checks ?? [],
        props.rightEvidence?.verifications ?? rightRaw?.verifications ?? [],
      ),
    [props.rightEvidence, rightRaw],
  );
  const alignedCheckRows = React.useMemo(
    () => alignChecksForComparison(leftChecks, rightChecks),
    [leftChecks, rightChecks],
  );

  if (props.attempts.length < 2) return null;
  const report =
    props.comparison?.left.attemptId === props.leftAttemptId &&
    props.comparison?.right.attemptId === props.rightAttemptId
      ? props.comparison
      : null;
  const leftPeriod = report?.left.primaryValue ?? undefined;
  const rightPeriod = report?.right.primaryValue ?? undefined;
  const exactDelta = bothDistinctValid ? (report?.primaryDelta ?? null) : null;
  const exactRatio = bothDistinctValid ? (report?.primaryRatio ?? null) : null;

  const leftInput = (props.leftEvidence?.input ?? {}) as Record<string, unknown>;
  const rightInput = (props.rightEvidence?.input ?? {}) as Record<string, unknown>;
  const inputKeys = [...new Set([...Object.keys(leftInput), ...Object.keys(rightInput)])].sort();

  return (
    <section className="attempt-card" data-testid="side-by-side-compare">
      <div className="row-between">
        <strong>{t("inspector.compareTitle")}</strong>
        <span className="pill accent mono">{t("inspector.compareDeltaDir")}</span>
      </div>

      <div className="row" style={{ gap: 6 }}>
        <label className="row" style={{ flex: 1, minWidth: 110, fontSize: 11.5 }}>
          <span className="muted">{t("inspector.compareSelectA")}</span>
          <select
            aria-label={t("inspector.compareSelectA")}
            value={props.leftAttemptId}
            disabled={props.disabled}
            onChange={e => props.onChangeLeft(e.target.value)}
            data-testid="compare-select-left"
            style={{ flex: 1, padding: "3px 6px", fontSize: 12 }}
          >
            {validAttempts.map(s => (
              <option key={s.attempt.id} value={s.attempt.id}>
                {s.attempt.id}
              </option>
            ))}
          </select>
        </label>
        <label className="row" style={{ flex: 1, minWidth: 110, fontSize: 11.5 }}>
          <span className="muted">{t("inspector.compareSelectB")}</span>
          <select
            aria-label={t("inspector.compareSelectB")}
            value={props.rightAttemptId}
            disabled={props.disabled}
            onChange={e => props.onChangeRight(e.target.value)}
            data-testid="compare-select-right"
            style={{ flex: 1, padding: "3px 6px", fontSize: 12 }}
          >
            {validAttempts.map(s => (
              <option key={s.attempt.id} value={s.attempt.id}>
                {s.attempt.id}
              </option>
            ))}
          </select>
        </label>
      </div>

      {excludedAttempts.length > 0 && (
        <div className="muted" style={{ fontSize: 11 }} data-testid="compare-excluded-note">
          {t("inspector.compareExcludedNote", {
            ids: excludedAttempts.map(e => e.attempt.id).join(", "),
          })}
        </div>
      )}

      {report && (report.left.openObjections.length || report.right.openObjections.length) ? (
        <p role="alert">{t("inspector.compareObjection")}</p>
      ) : !bothDistinctValid ? (
        <div className="muted" style={{ fontSize: 12 }}>
          {t("inspector.compareNeedTwo")}
        </div>
      ) : (
        <>
          <div className="row-between">
            <div className="row" style={{ gap: 6 }}>
              {exactDelta !== null && (
                <span className="pill accent mono" data-testid="compare-period-delta">
                  {report?.left.primaryLabel} Δ: {exactDelta >= 0 ? "+" : ""}
                  {exactDelta.toFixed(6)} {report?.primaryUnit}
                </span>
              )}
              {exactRatio !== null && (
                <span className="pill mono">
                  {t("inspector.compareRatio")}: {exactRatio.toFixed(4)}×
                </span>
              )}
            </div>
            <div className="lang-group">
              <button
                type="button"
                className={props.mode === "overlay" ? "active" : ""}
                onClick={() => props.onChangeMode("overlay")}
                data-testid="compare-mode-overlay"
              >
                <Layers size={11} />
                <span>{t("inspector.compareOverlay")}</span>
              </button>
              <button
                type="button"
                className={props.mode === "side-by-side" ? "active" : ""}
                onClick={() => props.onChangeMode("side-by-side")}
                data-testid="compare-mode-side"
              >
                <Columns2 size={11} />
                <span>{t("inspector.compareSideBySide")}</span>
              </button>
            </div>
          </div>

          <table className="compare-table" data-testid="compare-params-table">
            <thead>
              <tr>
                <th>{t("inspector.compareParam")}</th>
                <th>{props.leftAttemptId} (A)</th>
                <th>{props.rightAttemptId} (B)</th>
                <th>{t("inspector.compareDelta")}</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>{report?.left.primaryLabel}</td>
                <td className="mono">
                  {leftPeriod !== undefined ? leftPeriod.toFixed(6) + " " + report?.left.primaryUnit : "—"}
                </td>
                <td className="mono">
                  {rightPeriod !== undefined ? rightPeriod.toFixed(6) + " " + report?.right.primaryUnit : "—"}
                </td>
                <td className="mono">
                  {exactDelta !== null ? `${exactDelta >= 0 ? "+" : ""}${exactDelta.toFixed(6)}` : "—"}
                </td>
              </tr>
              {inputKeys.map(k => {
                const lv = leftInput[k];
                const rv = rightInput[k];
                const changed = JSON.stringify(lv) !== JSON.stringify(rv);
                const numDelta = typeof lv === "number" && typeof rv === "number" ? rv - lv : null;
                return (
                  <tr key={k} className={changed ? "compare-row-diff" : ""}>
                    <td>{localizeParamLabel(props.locale, k)}</td>
                    <td className="mono">{lv !== undefined ? String(lv) : "—"}</td>
                    <td className="mono">{rv !== undefined ? String(rv) : "—"}</td>
                    <td className="mono">
                      {numDelta !== null
                        ? `${numDelta >= 0 ? "+" : ""}${Number(numDelta.toPrecision(6))}`
                        : changed
                          ? "≠"
                          : "0"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {leftDerived && rightDerived && (
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <div className="section-header" style={{ padding: 0 }}>
                {t("inspector.compareStatusesTitle")}
              </div>
              <table className="compare-table" data-testid="compare-statuses-table">
                <thead>
                  <tr>
                    <th>{t("inspector.compareParam")}</th>
                    <th>{props.leftAttemptId} (A)</th>
                    <th>{props.rightAttemptId} (B)</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>{t("inspector.dimFreshness")}</td>
                    <td>{localizeFresh(props.locale, leftDerived.freshness)}</td>
                    <td>{localizeFresh(props.locale, rightDerived.freshness)}</td>
                  </tr>
                  <tr>
                    <td>{t("inspector.dimChecks")}</td>
                    <td className="mono">
                      {leftDerived.verification.passedCount}/{leftDerived.verification.totalCount}
                    </td>
                    <td className="mono">
                      {rightDerived.verification.passedCount}/{rightDerived.verification.totalCount}
                    </td>
                  </tr>
                  <tr>
                    <td>{t("inspector.dimDecision")}</td>
                    <td>{localizeDec(props.locale, leftDerived.decision.status)}</td>
                    <td>{localizeDec(props.locale, rightDerived.decision.status)}</td>
                  </tr>
                  <tr>
                    <td>{t("inspector.dimPublication")}</td>
                    <td>
                      {leftDerived.publication.status === "published"
                        ? t("inspector.published")
                        : t("inspector.unbound")}
                    </td>
                    <td>
                      {rightDerived.publication.status === "published"
                        ? t("inspector.published")
                        : t("inspector.unbound")}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}

          {alignedCheckRows.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <div className="section-header" style={{ padding: 0 }}>
                {t("inspector.compareChecksTitle")}
              </div>
              <table className="compare-table" data-testid="compare-checks-table">
                <thead>
                  <tr>
                    <th>{t("inspector.compareCheckName")}</th>
                    <th>{t("inspector.compareTolerance")}</th>
                    <th>{props.leftAttemptId} (A)</th>
                    <th>{props.rightAttemptId} (B)</th>
                  </tr>
                </thead>
                <tbody>
                  {alignedCheckRows.map(row => (
                    <tr key={row.key}>
                      <td>
                        {localizeCheckName(t, row.name)}
                        {row.engine ? <span className="muted"> ({row.engine})</span> : null}
                      </td>
                      <td className="mono">
                        {row.tolerancesDiffer ? (
                          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                            <span>A: {row.leftToleranceText}</span>
                            <span>B: {row.rightToleranceText}</span>
                          </div>
                        ) : row.left ? (
                          row.leftToleranceText
                        ) : (
                          row.rightToleranceText
                        )}
                      </td>
                      <td className="mono">
                        {row.left ? `${row.left.passed ? "✓" : "✕"} ${String(row.left.observed)}` : "—"}
                      </td>
                      <td className="mono">
                        {row.right ? `${row.right.passed ? "✓" : "✕"} ${String(row.right.observed)}` : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {props.mode === "overlay" ? (
            bothDistinctValid && leftCurve && rightCurve ? (
              <div data-testid="compare-svg-overlay">
                <Plot
                  t={t}
                  identity={JSON.stringify([leftCurve.attempt, rightCurve.attempt])}
                  source={{
                    A: leftCurve.attempt,
                    B: rightCurve.attempt,
                    conversion: rightCurve.plot.conversion,
                  }}
                  data={{
                    ...leftCurve.plot,
                    title: props.leftAttemptId + " / " + props.rightAttemptId,
                    series: [leftCurve, rightCurve].map(({ series, attempt }) => ({
                      ...series,
                      id: attempt.attemptId,
                      label: attempt.attemptId,
                    })),
                  }}
                />
              </div>
            ) : "reason" in overlayModel ? (
              <div className="muted" style={{ fontSize: 11.5 }}>
                {t("inspector.compareIncompatible", { reason: overlayModel.reason })}
              </div>
            ) : (
              <div className="compare-overlay-box" data-testid="compare-svg-overlay">
                {(!props.leftEvidence?.plot || !props.rightEvidence?.plot) && (
                  <small>{t("inspector.approximate")}</small>
                )}
                <svg viewBox="0 0 500 228" width="100%" role="img" aria-label={t("inspector.compareOverlay")}>
                  <rect x="44" y="18" width="440" height="174" fill="var(--bg-app)" stroke="var(--border)" />
                  <line x1="44" y1="105" x2="484" y2="105" stroke="var(--border-strong)" strokeDasharray="3 3" />
                  {overlayModel.xTicks.map((tk, idx) => (
                    <g key={`xt-${idx}`}>
                      <line x1={tk.px} y1="192" x2={tk.px} y2="196" stroke="var(--text-muted)" />
                      {idx > 0 && idx < overlayModel.xTicks.length - 1 && (
                        <line x1={tk.px} y1="18" x2={tk.px} y2="192" stroke="var(--border)" strokeOpacity="0.45" />
                      )}
                      <text x={tk.px} y="206" fontSize="9.5" textAnchor="middle" fill="var(--text-muted)">
                        {tk.label}
                      </text>
                    </g>
                  ))}
                  {overlayModel.yTicks.map((yk, idx) => (
                    <g key={`yt-${idx}`}>
                      <line x1="40" y1={yk.py} x2="44" y2={yk.py} stroke="var(--text-muted)" />
                      <text x="37" y={yk.py + 3} fontSize="9.5" textAnchor="end" fill="var(--text-muted)">
                        {yk.label}
                      </text>
                    </g>
                  ))}
                  <polyline points={overlayModel.leftPolyline} fill="none" stroke="#2563eb" strokeWidth="2" />
                  <polyline
                    points={overlayModel.rightPolyline}
                    fill="none"
                    stroke="#ea580c"
                    strokeWidth="2"
                    strokeDasharray="6 4"
                  />
                  <circle
                    cx={overlayModel.leftEndX}
                    cy={overlayModel.leftEndY}
                    r="3.5"
                    fill="#2563eb"
                    data-testid="compare-end-marker-left"
                  />
                  <circle
                    cx={overlayModel.rightEndX}
                    cy={overlayModel.rightEndY}
                    r="3.5"
                    fill="#ea580c"
                    data-testid="compare-end-marker-right"
                  />
                  <text x="44" y="222" fontSize="9.5" fill="var(--text-muted)">
                    t [{overlayModel.unitT}] · x [{overlayModel.unitX}]
                  </text>
                  <line x1="315" y1="10" x2="335" y2="10" stroke="#2563eb" strokeWidth="2" />
                  <text x="340" y="14" fontSize="10" fill="var(--text-primary)">
                    {props.leftAttemptId} (A)
                  </text>
                  <line x1="405" y1="10" x2="425" y2="10" stroke="#ea580c" strokeWidth="2" strokeDasharray="5 3" />
                  <text x="430" y="14" fontSize="10" fill="var(--text-primary)">
                    {props.rightAttemptId} (B)
                  </text>
                </svg>
                <div className="muted" style={{ fontSize: 10.5 }}>
                  {t("inspector.compareSvgNote")}
                </div>
              </div>
            )
          ) : (
            <div className="compare-grid">
              {[
                { id: props.leftAttemptId, svg: svgOf(props.leftEvidence) },
                { id: props.rightAttemptId, svg: svgOf(props.rightEvidence) },
              ].map(side => (
                <div key={side.id} className="compare-box">
                  <strong className="mono">{side.id}</strong>
                  {side.svg ? (
                    <img
                      alt={side.id}
                      style={{ width: "100%", marginTop: 6, background: "#fff", borderRadius: 4 }}
                      src={"data:image/svg+xml;charset=utf-8," + encodeURIComponent(side.svg)}
                    />
                  ) : (
                    <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
                      —
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
