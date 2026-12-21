import React from "react";
import { AlertTriangle, Scale, ShieldCheck, X } from "lucide-react";
import type { HarnessModelsResult, HarnessProfile } from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";

export type EvidencePacketPreview = {
  attemptId: string;
  bindingId: string;
  digest: string;
  artifactDigest: string;
  sourceDigest: string;
  inputRevision: string;
  sourceLength: number;
  sourceTruncated: boolean;
  maxSourceChars: number;
  checksCount: number;
  includedSections: string[];
  excludedSections: string[];
};

type Props = {
  locale: Locale;
  open: boolean;
  projectName: string;
  preview: EvidencePacketPreview | null;
  loadingPreview: boolean;
  harnesses: HarnessProfile[];
  probeMap?: Record<string, { cliStatus: string; authStatus: string }>;
  modelsByProfile: Record<string, HarnessModelsResult>;
  reviewerHarness: string;
  reviewerModelPin: string;
  busy: boolean;
  onChangeReviewerHarness: (id: string) => void;
  onChangeReviewerModelPin: (modelId: string) => void;
  onLoadModels: (profileId: string) => void;
  onConfirm: () => void;
  onClose: () => void;
};

export function ReviewDispatchModal(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate(props.locale, k, v);

  useLayer({
    id: "review-dispatch-modal",
    active: props.open,
    priority: LAYER_PRIORITY.MODAL,
    onEscape: () => props.onClose(),
  });

  React.useEffect(() => {
    if (props.open && props.reviewerHarness && !props.modelsByProfile[props.reviewerHarness]) {
      props.onLoadModels(props.reviewerHarness);
    }
  }, [props.open, props.reviewerHarness]);

  if (!props.open) return null;

  const reviewerModels = props.modelsByProfile[props.reviewerHarness]?.models ?? [];

  return (
    <>
      <div className="palette-backdrop" onClick={props.onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("reviewModal.title")}
        className="palette-modal acp-modal"
        data-testid="review-dispatch-modal"
      >
        <div className="row-between" style={{ marginBottom: 10 }}>
          <h2 className="acp-modal-title" style={{ margin: 0, display: "flex", alignItems: "center", gap: 7 }}>
            <Scale size={15} className="accent-icon" />
            <span>{t("reviewModal.title")}</span>
          </h2>
          <button type="button" className="ghost icon-only" onClick={props.onClose} aria-label={t("acpModal.cancel")}>
            <X size={14} />
          </button>
        </div>

        <div className="acp-modal-form">
          <div className="compare-box">
            <div className="section-header" style={{ padding: 0 }}>
              {t("reviewModal.objectSection")}
            </div>
            <div className="row" style={{ gap: 6, marginTop: 4 }}>
              <span className="pill mono">{props.projectName || "project"}</span>
              <span className="pill mono">{props.preview?.bindingId ?? "—"}</span>
              <span className="pill accent mono">{props.preview?.attemptId ?? "—"}</span>
              {props.preview?.inputRevision && (
                <span className="muted mono" style={{ fontSize: 11 }}>
                  rev {props.preview.inputRevision.slice(0, 10)}
                </span>
              )}
            </div>
          </div>

          <div className="compare-box" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div className="section-header" style={{ padding: 0 }}>
              {t("reviewModal.reviewerSection")}
            </div>
            <label>
              <span>{t("center.reviewerHarness")}</span>
              <select
                value={props.reviewerHarness}
                onChange={e => {
                  props.onChangeReviewerHarness(e.target.value);
                  props.onChangeReviewerModelPin("");
                }}
                data-testid="review-modal-harness-select"
              >
                {props.harnesses.map(h => (
                  <option key={h.id} value={h.id}>
                    {h.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{t("reviewModal.reviewerModelLabel")}</span>
              <select
                value={props.reviewerModelPin}
                onChange={e => props.onChangeReviewerModelPin(e.target.value)}
                data-testid="review-modal-model-select"
              >
                <option value="">{t("reviewModal.reviewerModelDefault")}</option>
                {reviewerModels
                  .filter(m => Boolean(m.id))
                  .map(m => (
                    <option key={m.id} value={m.id}>
                      {m.label} ({m.id})
                    </option>
                  ))}
              </select>
            </label>
            {(() => {
              const revProf = props.harnesses.find(h => h.id === props.reviewerHarness);
              const revProbe = props.probeMap?.[props.reviewerHarness];
              if (!revProbe || (revProbe.cliStatus !== "missing" && revProbe.authStatus !== "needs-login")) {
                return null;
              }
              const reason = revProbe.cliStatus === "missing" ? t("settings.cliMissing") : t("settings.authNeedsLogin");
              return (
                <div
                  className="banner warn"
                  style={{ padding: "6px 8px", fontSize: 11.5 }}
                  data-testid="reviewer-unavailable-warn"
                >
                  <AlertTriangle size={13} />
                  <span>
                    {t("settings.reviewerUnavailableWarn", {
                      name: revProf?.name ?? props.reviewerHarness,
                      reason,
                    })}
                  </span>
                </div>
              );
            })()}
          </div>

          {props.preview && (
            <div className="compare-box" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div>
                <div className="section-header" style={{ padding: 0 }}>
                  {t("reviewModal.includedTitle")}
                </div>
                <div style={{ fontSize: 12 }}>
                  {t("reviewModal.includedList", { count: props.preview.checksCount })}
                </div>
              </div>
              <div>
                <div className="section-header" style={{ padding: 0 }}>
                  {t("reviewModal.excludedTitle")}
                </div>
                <div className="muted" style={{ fontSize: 12 }}>
                  {t("reviewModal.excludedList")}
                </div>
              </div>
              <div className="row-between" style={{ fontSize: 11.5 }}>
                <span className="muted">{t("reviewModal.digestLabel")}</span>
                <span className="mono" data-testid="review-modal-digest">
                  {props.preview.digest.slice(0, 16)}…
                </span>
              </div>
              {props.preview.sourceTruncated && (
                <div
                  className="banner warn"
                  style={{ padding: "6px 8px", fontSize: 11.5 }}
                  data-testid="review-modal-truncation-warn"
                >
                  <AlertTriangle size={13} />
                  <span>{t("reviewModal.truncationWarn", { length: props.preview.sourceLength })}</span>
                </div>
              )}
            </div>
          )}

          <div className="row" style={{ fontSize: 11.5 }}>
            <ShieldCheck size={13} className="ok-icon" />
            <span className="muted">{t("reviewModal.policyBadge")}</span>
          </div>

          <div className="row" style={{ justifyContent: "flex-end", marginTop: 4 }}>
            <button type="button" className="ghost" onClick={props.onClose}>
              <span>{t("acpModal.cancel")}</span>
            </button>
            <button
              type="button"
              className="primary"
              disabled={props.busy || props.loadingPreview || !props.preview}
              onClick={props.onConfirm}
              data-testid="btn-confirm-cross-review"
            >
              <Scale size={13} />
              <span>{t("reviewModal.confirmBtn")}</span>
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
