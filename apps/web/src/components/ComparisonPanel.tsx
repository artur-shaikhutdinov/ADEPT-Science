import React from "react";
import { Columns2, Layers } from "lucide-react";
import type { ComparisonReport, ReviewObjection } from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { deriveScientificStatuses, type AttemptSummaryLike } from "../lib/scientificStatus.ts";
import { buildOverlaySvgModel, parseOscillatorSvg } from "../lib/svgOverlay.ts";

type Props = {
  locale: Locale;
  bindingId: string;
  attempts: AttemptSummaryLike[];
  objections: ReviewObjection[];
  leftAttemptId: string;
  rightAttemptId: string;
  mode: "overlay" | "side-by-side";
  comparison: ComparisonReport | null;
  leftEvidence: any;
  rightEvidence: any;
  onChangeLeft: (id: string) => void;
  onChangeRight: (id: string) => void;
  onChangeMode: (mode: "overlay" | "side-by-side") => void;
};

export function ComparisonPanel(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) =>
    translate(props.locale, k, v);

  const statuses = React.useMemo(
    () => props.attempts.map(a => ({ attempt: a, derived: deriveScientificStatuses(a, props.objections, props.bindingId) })),
    [props.attempts, props.objections, props.bindingId],
  );
  const validAttempts = statuses.filter(s => s.derived.eligibleForQuantitativeComparison);
  const excludedAttempts = statuses.filter(s => !s.derived.eligibleForQuantitativeComparison);

  const leftParsed = React.useMemo(
    () => parseOscillatorSvg(props.leftAttemptId, props.leftEvidence?.svg, props.comparison?.left?.period),
    [props.leftAttemptId, props.leftEvidence?.svg, props.comparison?.left?.period],
  );
  const rightParsed = React.useMemo(
    () => parseOscillatorSvg(props.rightAttemptId, props.rightEvidence?.svg, props.comparison?.right?.period),
    [props.rightAttemptId, props.rightEvidence?.svg, props.comparison?.right?.period],
  );
  const overlayModel = React.useMemo(
    () => buildOverlaySvgModel(leftParsed, rightParsed),
    [leftParsed, rightParsed],
  );

  if (props.attempts.length < 2) return null;

  const leftRaw = validAttempts.find(s => s.attempt.id === props.leftAttemptId)?.attempt;
  const rightRaw = validAttempts.find(s => s.attempt.id === props.rightAttemptId)?.attempt;
  const bothDistinctValid =
    Boolean(leftRaw && rightRaw && props.leftAttemptId !== props.rightAttemptId);

  // Exact pre-rounding delta (B - A) & ratio (B / A) from raw manifest values
  const leftPeriod = leftRaw?.period;
  const rightPeriod = rightRaw?.period;
  const unitsCompatible =
    !leftParsed || !rightParsed || (leftParsed.unitX === rightParsed.unitX && leftParsed.unitT === rightParsed.unitT);
  const exactDelta =
    bothDistinctValid && unitsCompatible && leftPeriod !== undefined && rightPeriod !== undefined
      ? rightPeriod - leftPeriod
      : null;
  const exactRatio =
    bothDistinctValid && unitsCompatible && leftPeriod !== undefined && rightPeriod !== undefined && leftPeriod !== 0
      ? rightPeriod / leftPeriod
      : null;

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

      {!bothDistinctValid ? (
        <div className="muted" style={{ fontSize: 12 }}>
          {t("inspector.compareNeedTwo")}
        </div>
      ) : (
        <>
          <div className="row-between">
            <div className="row" style={{ gap: 6 }}>
              {exactDelta !== null && (
                <span className="pill accent mono" data-testid="compare-period-delta">
                  {t("inspector.deltaPeriod")}: {exactDelta >= 0 ? "+" : ""}
                  {exactDelta.toFixed(6)} s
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
                <td className="mono">period [s]</td>
                <td className="mono">{leftPeriod !== undefined ? leftPeriod.toFixed(6) : "—"}</td>
                <td className="mono">{rightPeriod !== undefined ? rightPeriod.toFixed(6) : "—"}</td>
                <td className="mono">
                  {exactDelta !== null ? `${exactDelta >= 0 ? "+" : ""}${exactDelta.toFixed(6)}` : "—"}
                </td>
              </tr>
              {inputKeys.map(k => {
                const lv = leftInput[k];
                const rv = rightInput[k];
                const changed = JSON.stringify(lv) !== JSON.stringify(rv);
                const numDelta =
                  typeof lv === "number" && typeof rv === "number" ? rv - lv : null;
                return (
                  <tr key={k} className={changed ? "compare-row-diff" : ""}>
                    <td className="mono">{k}</td>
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

          {props.mode === "overlay" ? (
            "reason" in overlayModel ? (
              <div className="muted" style={{ fontSize: 11.5 }}>
                {t("inspector.compareIncompatible", { reason: overlayModel.reason })}
              </div>
            ) : (
              <div className="compare-overlay-box" data-testid="compare-svg-overlay">
                <svg viewBox="0 0 500 220" width="100%" role="img" aria-label={t("inspector.compareOverlay")}>
                  <rect x="44" y="18" width="440" height="174" fill="var(--bg-app)" stroke="var(--border)" />
                  <line x1="44" y1="105" x2="484" y2="105" stroke="var(--border-strong)" strokeDasharray="3 3" />
                  <polyline
                    points={overlayModel.leftPolyline}
                    fill="none"
                    stroke="#2563eb"
                    strokeWidth="2"
                  />
                  <polyline
                    points={overlayModel.rightPolyline}
                    fill="none"
                    stroke="#ea580c"
                    strokeWidth="2"
                    strokeDasharray="6 4"
                  />
                  <circle cx={overlayModel.leftEndX} cy="105" r="3" fill="#2563eb" />
                  <circle cx={overlayModel.rightEndX} cy="105" r="3" fill="#ea580c" />
                  <text x="44" y="210" fontSize="10" fill="var(--text-muted)">
                    t = 0…{overlayModel.sharedMaxT.toPrecision(4)} {overlayModel.unitT} · x ∈ ±
                    {overlayModel.sharedMaxAbsX.toPrecision(4)} {overlayModel.unitX}
                  </text>
                  <line x1="315" y1="10" x2="335" y2="10" stroke="#2563eb" strokeWidth="2" />
                  <text x="340" y="14" fontSize="10" fill="var(--text-primary)">
                    {props.leftAttemptId} (A)
                  </text>
                  <line
                    x1="405"
                    y1="10"
                    x2="425"
                    y2="10"
                    stroke="#ea580c"
                    strokeWidth="2"
                    strokeDasharray="5 3"
                  />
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
                { id: props.leftAttemptId, ev: props.leftEvidence },
                { id: props.rightAttemptId, ev: props.rightEvidence },
              ].map(side => (
                <div key={side.id} className="compare-box">
                  <strong className="mono">{side.id}</strong>
                  {side.ev?.svg ? (
                    <img
                      alt={side.id}
                      style={{ width: "100%", marginTop: 6, background: "#fff", borderRadius: 4 }}
                      src={"data:image/svg+xml;charset=utf-8," + encodeURIComponent(side.ev.svg)}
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
