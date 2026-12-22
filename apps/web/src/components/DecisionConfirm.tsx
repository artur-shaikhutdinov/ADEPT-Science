import React from "react";
import { CheckCircle2, RotateCcw, Send, X } from "lucide-react";
import type { Decision } from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale, type MessageKey } from "../i18n/index.ts";
import {
  acceptPreview,
  DECISION_HOLD_MS,
  reasonProblem,
  REVIEW_REASON_MAX,
  type HeldDecision,
  type ReviewSummaryLike,
  type ValuePreview,
} from "../lib/reviewDecision.ts";

/**
 * Moves focus back after the confirm step or the hold bar goes away: to the button that opened the confirm step if it
 * is still there and enabled, otherwise to the attempt card. Runs after the next render so the target exists.
 */
export function focusDecisionControl(testId: string | null | undefined, candidate: string) {
  window.setTimeout(() => {
    const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${CSS.escape(id)}"]`);
    const usable = (el: HTMLElement | null) =>
      el && el.isConnected && !(el as HTMLButtonElement).disabled ? el : null;
    (usable(testId ? byTestId(testId) : null) ?? usable(byTestId(`attempt-card-${candidate}`)))?.focus();
  }, 0);
}

function formatValue(locale: Locale, v: ValuePreview): string {
  return v.value != null ? `${v.value.toFixed(6)} ${v.unit}`.trim() : translate(locale, "decision.noValue");
}

type ConfirmProps = {
  locale: Locale;
  summary: ReviewSummaryLike;
  candidate: string;
  decision: Decision;
  reason: string;
  onChangeReason: (reason: string) => void;
  /** False while the host is unreachable, a decision is held or the outbox is not empty. */
  canConfirm: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

/**
 * FUN-02 (#79): the confirm step shared by the attempt card and the sticky "Selected result" bar. Reject needs a
 * reason; Accept shows the binding, the value it replaces and the new value before anything is held or sent.
 */
export function DecisionConfirm(props: ConfirmProps) {
  const t = (k: MessageKey, v?: Record<string, string | number>) => translate(props.locale, k, v);
  const reject = props.decision === "Rejected";
  const problem = reject ? reasonProblem(props.reason) : null;
  const preview = reject ? null : acceptPreview(props.summary, props.candidate);
  const reasonRef = React.useRef<HTMLTextAreaElement>(null);
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  const hintId = `decision-reason-hint-${props.candidate}`;
  const previewId = `decision-accept-preview-${props.candidate}`;

  // Reject starts in the reason field. Accept starts on Cancel, never on the button that publishes, so a repeated or
  // held Enter cannot confirm before the preview has been read.
  React.useEffect(() => {
    (reject ? reasonRef.current : cancelRef.current)?.focus();
  }, [reject]);

  return (
    <section
      className="decision-confirm"
      aria-label={t(reject ? "decision.confirmRejectTitle" : "decision.confirmAcceptTitle", {
        candidate: props.candidate,
      })}
      aria-describedby={preview ? previewId : undefined}
      data-testid="decision-confirm"
      data-decision={props.decision}
      data-candidate={props.candidate}
      onKeyDown={e => {
        if (e.key === "Escape") {
          e.stopPropagation();
          props.onCancel();
        }
      }}
    >
      <strong>
        {t(reject ? "decision.confirmRejectTitle" : "decision.confirmAcceptTitle", { candidate: props.candidate })}
      </strong>
      {preview && (
        <div id={previewId} className="mono" style={{ fontSize: 11.5 }} data-testid="decision-accept-preview">
          <div>{t("decision.binding", { bindingId: preview.bindingId })}</div>
          <div>
            {preview.current
              ? t("decision.replaces", {
                  attempt: preview.current.attemptId,
                  value: formatValue(props.locale, preview.current),
                })
              : t("decision.replacesNothing")}
          </div>
          <div>
            {t("decision.newValue", {
              attempt: preview.next.attemptId,
              value: formatValue(props.locale, preview.next),
            })}
          </div>
        </div>
      )}
      {reject && (
        <>
          <textarea
            ref={reasonRef}
            rows={2}
            required
            aria-required="true"
            aria-invalid={problem !== null}
            aria-describedby={hintId}
            aria-label={t("decision.reasonLabel", { candidate: props.candidate })}
            placeholder={t("inspector.reasonPlaceholder")}
            maxLength={REVIEW_REASON_MAX}
            value={props.reason}
            onChange={e => props.onChangeReason(e.target.value)}
            data-testid="decision-reason"
          />
          <div id={hintId} className="muted" style={{ fontSize: 11 }}>
            {problem === "tooLong"
              ? t("decision.reasonTooLong", { max: REVIEW_REASON_MAX })
              : problem === "empty"
                ? t("decision.reasonRequired")
                : ""}
          </div>
        </>
      )}
      <div className="row">
        <button
          type="button"
          className={reject ? "danger" : "primary"}
          aria-describedby={preview ? previewId : undefined}
          disabled={!props.canConfirm || problem !== null}
          onClick={props.onConfirm}
          data-testid="decision-confirm-submit"
        >
          {reject ? null : <CheckCircle2 size={12} />}
          {t(reject ? "decision.confirmReject" : "decision.confirmAccept")}
        </button>
        <button ref={cancelRef} type="button" className="ghost" onClick={props.onCancel} data-testid="decision-cancel">
          <X size={12} />
          {t("decision.cancel")}
        </button>
      </div>
    </section>
  );
}

type HoldProps = {
  locale: Locale;
  held: HeldDecision;
  onUndo: () => void;
  onSendNow: () => void;
};

/** FUN-02 (#79): the 10 s window after Confirm. Nothing has been written to the outbox or sent yet. */
function DecisionHoldBar(props: HoldProps) {
  const t = (k: MessageKey, v?: Record<string, string | number>) => translate(props.locale, k, v);
  const remaining = () => Math.max(0, Math.ceil((props.held.deadline - Date.now()) / 1000));
  const [seconds, setSeconds] = React.useState(remaining);
  const undoRef = React.useRef<HTMLButtonElement>(null);
  const { entry } = props.held;
  const textId = `decision-hold-text-${entry.requestId}`;

  React.useEffect(() => {
    setSeconds(remaining());
    const id = window.setInterval(() => setSeconds(remaining()), 250);
    return () => window.clearInterval(id);
  }, [props.held.deadline]);

  React.useEffect(() => {
    undoRef.current?.focus();
  }, [entry.requestId]);

  return (
    <section
      className="banner warn decision-hold"
      aria-label={t("decision.holdLabel")}
      data-testid="decision-hold"
      data-decision={entry.decision}
      data-candidate={entry.candidate}
      onKeyDown={e => {
        // Escape means "back out": undo the decision rather than let a layer close and leave the timer running.
        if (e.key === "Escape") {
          e.stopPropagation();
          props.onUndo();
        }
      }}
    >
      <span className="row" style={{ flex: 1, minWidth: 0 }}>
        {/* The countdown is not a live region: the layer announces the hold once when it starts. */}
        <span id={textId} data-testid="decision-hold-text">
          {t(entry.decision === "Rejected" ? "decision.holdRejected" : "decision.holdAccepted", {
            candidate: entry.candidate,
            seconds,
          })}
        </span>
      </span>
      <span className="row">
        <button
          ref={undoRef}
          type="button"
          aria-describedby={textId}
          onClick={props.onUndo}
          data-testid="decision-hold-undo"
        >
          <RotateCcw size={12} />
          {t("decision.undo")}
        </button>
        <button
          type="button"
          className="primary"
          aria-describedby={textId}
          onClick={props.onSendNow}
          data-testid="decision-hold-send-now"
        >
          <Send size={12} />
          {t("decision.sendNow")}
        </button>
      </span>
    </section>
  );
}

type LayerProps = {
  locale: Locale;
  held: HeldDecision | null;
  /** data-testid of the button that opened the confirm step, to return focus to when the hold ends. */
  returnFocusTo: string | null;
  onUndo: () => void;
  onSendNow: () => void;
};

/**
 * FUN-02 (#79): rendered by App outside the right rail and the view switch, so Undo stays visible for the whole hold
 * whatever the user closes or opens meanwhile. The polite live region is always mounted and announces each hold once.
 */
export function DecisionHoldLayer(props: LayerProps) {
  const t = (k: MessageKey, v?: Record<string, string | number>) => translate(props.locale, k, v);
  const [announcement, setAnnouncement] = React.useState("");
  const last = React.useRef<{ candidate: string; returnFocusTo: string | null } | null>(null);
  const requestId = props.held?.entry.requestId ?? null;

  React.useEffect(() => {
    if (props.held) {
      const { candidate, decision } = props.held.entry;
      last.current = { candidate, returnFocusTo: props.returnFocusTo };
      setAnnouncement(
        t(decision === "Rejected" ? "decision.holdAnnounceRejected" : "decision.holdAnnounceAccepted", {
          candidate,
          seconds: Math.round(DECISION_HOLD_MS / 1000),
        }),
      );
      return;
    }
    setAnnouncement("");
    // The bar just went away. If it had focus, focus is now on <body>: give it back to the card.
    const prev = last.current;
    last.current = null;
    if (prev && (!document.activeElement || document.activeElement === document.body)) {
      focusDecisionControl(prev.returnFocusTo, prev.candidate);
    }
  }, [requestId]);

  return (
    <>
      <div className="sr-only" role="status" aria-live="polite" data-testid="decision-hold-announce">
        {announcement}
      </div>
      {props.held && (
        <div className="decision-hold-layer">
          <DecisionHoldBar locale={props.locale} held={props.held} onUndo={props.onUndo} onSendNow={props.onSendNow} />
        </div>
      )}
    </>
  );
}
