import React from "react";
import { Beaker, CheckCircle2, FlaskConical, Play, Scale, Send, Square, XCircle } from "lucide-react";
import type { HarnessProfile, PermissionMode } from "../../../../packages/contracts/src/index.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { MathBlock } from "./MathBlock.tsx";

export type WorkbenchItem = {
  id: string;
  kind: "user" | "assistant" | "cas" | "units" | "review";
  title: string;
  body: string;
  tex?: string;
  passed?: boolean;
  attemptRefs?: string[];
  meta?: string;
};

type Props = {
  locale: Locale;
  harnesses: HarnessProfile[];
  selectedHarness: string;
  reviewerHarness: string;
  modelPin: string;
  mode: "plan" | "research" | "build" | "review";
  permissionMode: PermissionMode;
  prompt: string;
  sendingTurn: boolean;
  busy: boolean;
  connected: boolean;
  items: WorkbenchItem[];
  onSelectHarness: (id: string) => void;
  onSelectReviewerHarness: (id: string) => void;
  onChangeModelPin: (v: string) => void;
  onChangeMode: (m: "plan" | "research" | "build" | "review") => void;
  onChangePermissionMode: (p: PermissionMode) => void;
  onChangePrompt: (v: string) => void;
  onSendTurn: () => void;
  onCancelTurn: () => void;
  onQuickOscillator: () => void;
  onQuickChecks: () => void;
  onQuickCrossReview: () => void;
  onOpenEvidence: (attemptId: string) => void;
};

export function CenterStage(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) =>
    translate(props.locale, k, v);

  return (
    <main className="pane center-pane">
      <div className="quick-bar">
        <button
          disabled={props.busy || !props.connected}
          onClick={props.onQuickOscillator}
          data-testid="btn-run-oscillator"
        >
          <Play size={13} />
          {t("center.quickOscillator")}
        </button>
        <button
          disabled={props.busy || !props.connected}
          onClick={props.onQuickChecks}
          data-testid="btn-run-checks"
        >
          <FlaskConical size={13} />
          {t("center.quickChecks")}
        </button>
        <button
          disabled={props.busy || !props.connected}
          onClick={props.onQuickCrossReview}
          data-testid="btn-cross-review"
        >
          <Scale size={13} />
          {t("center.quickCrossReview")}
        </button>
        <select
          aria-label={t("center.reviewerHarness")}
          value={props.reviewerHarness}
          onChange={e => props.onSelectReviewerHarness(e.target.value)}
          data-testid="reviewer-harness-select"
        >
          {props.harnesses.map(h => (
            <option key={h.id} value={h.id}>
              {t("center.reviewerHarness")}: {h.name}
            </option>
          ))}
        </select>
      </div>

      <div className="pane-scroll" data-testid="turn-stream">
        {props.items.length === 0 ? (
          <div className="turn-card">
            <div className="row">
              <Beaker size={15} />
              <strong>{t("center.title")}</strong>
            </div>
            <p className="muted" style={{ margin: 0 }}>
              {t("center.emptyStream")}
            </p>
            <MathBlock display tex={String.raw`T = 2\pi\sqrt{\frac{m}{k}}, \quad \omega = \sqrt{\frac{k}{m}}`} />
          </div>
        ) : (
          props.items.map(item => (
            <article
              key={item.id}
              className={`turn-card ${item.kind} ${item.passed === false ? "check-fail" : ""}`}
              data-testid={`stream-card-${item.kind}`}
            >
              <div className="row-between">
                <strong>{item.title}</strong>
                <div className="row">
                  {item.passed !== undefined && (
                    <span className={`pill ${item.passed ? "ok" : "danger"}`}>
                      {item.passed ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
                      {item.passed ? t("center.passed") : t("center.failed")}
                    </span>
                  )}
                  {item.meta && <span className="muted mono">{item.meta}</span>}
                </div>
              </div>
              {item.tex && <MathBlock display tex={item.tex} />}
              <div style={{ whiteSpace: "pre-wrap" }}>{item.body}</div>
              {item.attemptRefs && item.attemptRefs.length > 0 && (
                <div className="row">
                  {item.attemptRefs.map(ref => (
                    <button
                      key={ref}
                      className="pill accent"
                      onClick={() => props.onOpenEvidence(ref)}
                      data-testid={`pill-run-${ref}`}
                    >
                      {`<run:${ref}/>`}
                    </button>
                  ))}
                </div>
              )}
            </article>
          ))
        )}
      </div>

      <div className="composer">
        <div className="composer-row">
          <select
            value={props.selectedHarness}
            onChange={e => props.onSelectHarness(e.target.value)}
            data-testid="composer-harness"
          >
            {props.harnesses.map(h => (
              <option key={h.id} value={h.id}>
                {h.name} ({h.id})
              </option>
            ))}
          </select>

          <select
            value={props.mode}
            onChange={e => props.onChangeMode(e.target.value as Props["mode"])}
            data-testid="composer-mode"
          >
            <option value="plan">{t("center.modePlan")}</option>
            <option value="research">{t("center.modeResearch")}</option>
            <option value="build">{t("center.modeBuild")}</option>
            <option value="review">{t("center.modeReview")}</option>
          </select>

          <select
            value={props.permissionMode}
            onChange={e => props.onChangePermissionMode(e.target.value as PermissionMode)}
            data-testid="composer-permission"
          >
            <option value="supervised">{t("center.permSupervised")}</option>
            <option value="auto-edit">{t("center.permAutoEdit")}</option>
            <option value="auto">{t("center.permAuto")}</option>
            <option value="full">{t("center.permFull")}</option>
          </select>

          <input
            value={props.modelPin}
            onChange={e => props.onChangeModelPin(e.target.value)}
            placeholder={t("center.modelPlaceholder")}
            style={{ flex: 1, minWidth: 180 }}
            data-testid="composer-model"
          />
        </div>

        <textarea
          value={props.prompt}
          onChange={e => props.onChangePrompt(e.target.value)}
          placeholder={t("center.promptPlaceholder")}
          data-testid="composer-input"
          onKeyDown={e => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !props.sendingTurn) {
              e.preventDefault();
              props.onSendTurn();
            }
          }}
        />

        <div className="row-between">
          <div className="row">
            <button
              className="ghost"
              type="button"
              onClick={() => props.onChangePrompt((props.prompt ? props.prompt + " " : "") + "@run:R2")}
            >
              @run:R2
            </button>
            <button
              className="ghost"
              type="button"
              onClick={() =>
                props.onChangePrompt((props.prompt ? props.prompt + " " : "") + "@binding:oscillator.period")
              }
            >
              @binding:oscillator.period
            </button>
          </div>
          <div className="row">
            {props.sendingTurn && (
              <button className="danger" onClick={props.onCancelTurn} data-testid="composer-cancel">
                <Square size={12} />
                {t("center.cancel")}
              </button>
            )}
            <button
              className="primary"
              disabled={props.sendingTurn || !props.connected || !props.prompt.trim()}
              onClick={props.onSendTurn}
              data-testid="composer-send"
            >
              <Send size={13} />
              {t("center.send")}
            </button>
          </div>
        </div>
      </div>
    </main>
  );
}
