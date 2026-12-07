import React from "react";
import { Beaker, CheckCircle2, FlaskConical, Loader2, Play, Scale, Send, Square, XCircle } from "lucide-react";
import type { HarnessModelsResult, HarnessProfile, PermissionMode } from "../../../../packages/contracts/src/index.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { MathBlock } from "./MathBlock.tsx";
import { ModelPicker, type ReasoningEffort, type SpeedMode } from "./ModelPicker.tsx";
import { RichMessageBody } from "./RichMessageBody.tsx";

export type WorkbenchItem = {
  id: string;
  kind: "user" | "assistant" | "cas" | "units" | "review";
  title: string;
  body: string;
  tex?: string;
  passed?: boolean;
  attemptRefs?: string[];
  meta?: string;
  status?: "thinking" | "streaming" | "done" | "cancelled" | "error";
  startedAt?: number;
  elapsedMs?: number;
};

type Props = {
  locale: Locale;
  harnesses: HarnessProfile[];
  probeMap: Record<string, { cliStatus: string; authStatus: string }>;
  modelsByProfile: Record<string, HarnessModelsResult>;
  loadingProfileId: string | null;
  selectedHarness: string;
  reviewerHarness: string;
  modelPin: string;
  reasoning: ReasoningEffort;
  speed: SpeedMode;
  mode: "plan" | "research" | "build" | "review";
  permissionMode: PermissionMode;
  prompt: string;
  sendingTurn: boolean;
  busy: boolean;
  connected: boolean;
  items: WorkbenchItem[];
  onLoadModels: (profileId: string, refresh?: boolean) => void;
  onSelectModel: (harnessId: string, modelPin: string) => void;
  onSelectReviewerHarness: (id: string) => void;
  onChangeReasoning: (r: ReasoningEffort) => void;
  onChangeSpeed: (s: SpeedMode) => void;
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

  const streamRef = React.useRef<HTMLDivElement>(null);
  const [now, setNow] = React.useState(() => Date.now());
  const hasActiveTurn = props.items.some(i => i.status === "thinking" || i.status === "streaming");

  React.useEffect(() => {
    if (!hasActiveTurn) return;
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [hasActiveTurn]);

  React.useEffect(() => {
    if (streamRef.current) {
      streamRef.current.scrollTop = streamRef.current.scrollHeight;
    }
  }, [props.items]);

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

      <div className="pane-scroll" data-testid="turn-stream" ref={streamRef}>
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
          props.items.map(item => {
            const isWorking = item.status === "thinking" || item.status === "streaming";
            const elapsedSec = isWorking && item.startedAt
              ? Math.max(0.5, (now - item.startedAt) / 1000).toFixed(1)
              : item.elapsedMs !== undefined
                ? (item.elapsedMs / 1000).toFixed(1)
                : null;
            return (
              <article
                key={item.id}
                className={`turn-card ${item.kind} ${item.passed === false || item.status === "error" ? "check-fail" : ""} ${isWorking ? "working" : ""}`}
                data-testid={item.status === "thinking" ? "turn-thinking-card" : `stream-card-${item.kind}`}
              >
                <div className="row-between">
                  <strong className="row">
                    {isWorking && <Loader2 size={13} className="spin accent-icon" />}
                    <span>{item.title}</span>
                  </strong>
                  <div className="row">
                    {isWorking && (
                      <span className="pill accent mono">
                        {item.status === "thinking" ? t("center.thinking") : t("center.streaming")}
                        {elapsedSec ? ` · ${elapsedSec}s` : ""}
                      </span>
                    )}
                    {!isWorking && item.status === "cancelled" && (
                      <span className="pill warn">{t("center.cancelled")}</span>
                    )}
                    {!isWorking && item.status === "error" && (
                      <span className="pill danger">{t("center.failed")}</span>
                    )}
                    {!isWorking && item.status === "done" && elapsedSec && (
                      <span className="muted mono" style={{ fontSize: 11 }}>
                        {t("center.workedFor", { sec: elapsedSec })}
                      </span>
                    )}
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
                {item.status === "thinking" && !item.body ? (
                  <div className="muted" style={{ fontStyle: "italic" }}>
                    {t("center.waitingForResponse")}
                  </div>
                ) : item.kind === "user" ? (
                  <div style={{ whiteSpace: "pre-wrap" }}>{item.body}</div>
                ) : (
                  <div>
                    <RichMessageBody text={item.body} onOpenEvidence={props.onOpenEvidence} />
                    {item.status === "streaming" && <span className="stream-cursor">▍</span>}
                  </div>
                )}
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
            );
          })
        )}
      </div>

      <div className="composer">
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
            <ModelPicker
              locale={props.locale}
              harnesses={props.harnesses}
              probeMap={props.probeMap}
              modelsByProfile={props.modelsByProfile}
              loadingProfileId={props.loadingProfileId}
              selectedHarness={props.selectedHarness}
              modelPin={props.modelPin}
              reasoning={props.reasoning}
              speed={props.speed}
              permissionMode={props.permissionMode}
              onLoadModels={props.onLoadModels}
              onSelectModel={props.onSelectModel}
              onChangeReasoning={props.onChangeReasoning}
              onChangeSpeed={props.onChangeSpeed}
              onChangePermissionMode={props.onChangePermissionMode}
            />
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
