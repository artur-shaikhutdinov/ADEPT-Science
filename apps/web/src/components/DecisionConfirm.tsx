import React from "react";
import { CheckCircle2, RotateCcw, Send, X } from "lucide-react";
import type { DecisionStatus, GraphSnapshot } from "../../../../packages/contracts/src/browser.ts";
import { withdrawalImpact } from "../../../../packages/domain/src/impact.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";
import { translate, type Locale, type MessageKey } from "../i18n/index.ts";
import { decisionLine } from "../lib/decisionText.ts";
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
  /** For what depends on an accepted result. Null while it is not known. */
  graph: GraphSnapshot | null;
  candidate: string;
  decision: DecisionStatus;
  reason: string;
  onChangeReason: (reason: string) => void;
  /** False while the host is unreachable, a decision is held or the outbox is not empty. */
  canConfirm: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

const TEXTS = {
  Accepted: { title: "decision.confirmAcceptTitle", confirm: "decision.confirmAccept" },
  Rejected: { title: "decision.confirmRejectTitle", confirm: "decision.confirmReject" },
  Withdrawn: { title: "decision.confirmWithdrawTitle", confirm: "decision.confirmWithdraw" },
} as const;

/** The documents that are named in the confirm step. The graph view shows the others. */
const DOCUMENTS_SHOWN = 8;

/** What the withdrawal of the decision in force changes (#110). */
function WithdrawalImpact({ locale, summary, graph, candidate }: Omit<ConfirmProps, "decision">) {
  const t = (k: MessageKey, v?: Record<string, string | number>) => translate(locale, k, v);
  const attempt = summary.attempts.find(a => a.id === candidate);
  const { bindingId, current } = acceptPreview(summary, candidate);
  const accepted = attempt?.review === "Accepted";
  const stale = React.useMemo(() => {
    if (!accepted || !graph) return [];
    const nodes = new Map(graph.nodes.map(n => [n.id, n]));
    const affected = withdrawalImpact(nodes, graph.edges, bindingId, candidate).map(step => nodes.get(step.id)!);
    return affected.filter(n => n.freshness !== "stale");
  }, [accepted, graph, bindingId, candidate]);
  const documents = stale.filter(n => n.kind === "manuscript_fragment" || n.kind === "publication");
  const others = stale.length - documents.length;

  return (
    <>
      {attempt?.receipt && <div className="muted mono">{decisionLine(t, attempt.receipt, locale)}</div>}
      {accepted && (
        <>
          <div>
            {t("decision.withdrawUnbinds", {
              bindingId,
              attempt: candidate,
              value: current ? formatValue(locale, current) : "",
            })}
          </div>
          <div>
            {t(
              !graph
                ? "decision.withdrawStalesUnknown"
                : documents.length
                  ? "decision.withdrawStales"
                  : "decision.withdrawStalesNothing",
            )}
          </div>
          {documents.length > 0 && (
            <ul data-testid="decision-withdraw-documents">
              {documents.slice(0, DOCUMENTS_SHOWN).map(n => (
                <li key={n.id}>{n.label}</li>
              ))}
              {documents.length > DOCUMENTS_SHOWN && (
                <li>{t("decision.withdrawMoreDocuments", { count: documents.length - DOCUMENTS_SHOWN })}</li>
              )}
            </ul>
          )}
          {others > 0 && <div>{t("decision.withdrawOthers", { count: others })}</div>}
        </>
      )}
      <div>{t("decision.withdrawReopens", { candidate })}</div>
    </>
  );
}

/**
 * FUN-02 (#79): the confirm step shared by the attempt card and the sticky "Selected result" bar. Reject needs a
 * reason; Accept shows the binding, the value it replaces and the new value before anything is held or sent. To withdraw a
 * decision (#110) needs a reason too, and shows what it changes.
 */
export function DecisionConfirm(props: ConfirmProps) {
  const t = (k: MessageKey, v?: Record<string, string | number>) => translate(props.locale, k, v);
  const { decision, candidate } = props;
  const reject = decision === "Rejected";
  const withdraw = decision === "Withdrawn";
  const texts = TEXTS[decision];
  const problem = decision === "Accepted" ? null : reasonProblem(props.reason);
  const preview = decision === "Accepted" ? acceptPreview(props.summary, candidate) : null;
  // An acceptance is not withdrawn before its consequences can be shown.
  const accepted = props.summary.attempts.find(a => a.id === candidate)?.review === "Accepted";
  const impactUnknown = withdraw && accepted && !props.graph;
  const reasonRef = React.useRef<HTMLTextAreaElement>(null);
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  const hintId = `decision-reason-hint-${props.candidate}`;
  const previewId = reject ? undefined : `decision-preview-${props.candidate}`;

  // Reject starts in the reason field. Accept and Withdraw start on Cancel, never on the button that acts, so a repeated
  // or held Enter cannot confirm before the preview has been read.
  // Escape closes the question, not the drawer or the panel around it.
  const { CONFIRM: priority } = LAYER_PRIORITY;
  useLayer({ id: "decision-confirm", active: true, priority, onEscape: props.onCancel, restoreFocus: false });

  React.useEffect(() => {
    (reject ? reasonRef.current : cancelRef.current)?.focus();
  }, [reject]);

  return (
    <section
      className="decision-confirm"
      aria-label={t(texts.title, { candidate })}
      aria-describedby={previewId}
      data-testid="decision-confirm"
      data-decision={props.decision}
      data-candidate={props.candidate}
    >
      <strong>{t(texts.title, { candidate })}</strong>
      {withdraw && (
        <div id={previewId} className="decision-withdraw-impact" data-testid="decision-withdraw-impact">
          <WithdrawalImpact {...props} />
        </div>
      )}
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
      {(reject || withdraw) && (
        <>
          <textarea
            ref={reasonRef}
            rows={2}
            required
            aria-required="true"
            aria-invalid={problem !== null}
            aria-describedby={hintId}
            aria-label={t(withdraw ? "decision.withdrawReasonLabel" : "decision.reasonLabel", { candidate })}
            placeholder={t(withdraw ? "decision.withdrawReasonPlaceholder" : "inspector.reasonPlaceholder")}
            maxLength={REVIEW_REASON_MAX}
            value={props.reason}
            onChange={e => props.onChangeReason(e.target.value)}
            data-testid="decision-reason"
          />
          <div id={hintId} className="muted" style={{ fontSize: 11 }}>
            {problem === "tooLong"
              ? t("decision.reasonTooLong", { max: REVIEW_REASON_MAX })
              : problem === "empty"
                ? t(withdraw ? "decision.withdrawReasonRequired" : "decision.reasonRequired")
                : ""}
          </div>
        </>
      )}
      <div className="row">
        <button
          type="button"
          className={decision === "Accepted" ? "primary" : "danger"}
          aria-describedby={previewId}
          disabled={!props.canConfirm || impactUnknown || problem !== null}
          onClick={props.onConfirm}
          data-testid="decision-confirm-submit"
        >
          {decision === "Accepted" && <CheckCircle2 size={12} />}
          {t(texts.confirm)}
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
  const barRef = React.useRef<HTMLElement>(null);
  const { entry } = props.held;
  const textId = `decision-hold-text-${entry.requestId}`;

  // Escape means "back out": while the focus is here it undoes the decision, rather than close what is open below and leave
  // the timer running. Elsewhere it is for what the user has gone on to.
  const { POPOVER: priority } = LAYER_PRIORITY;
  const onEscape = () => {
    if (!barRef.current?.contains(document.activeElement)) return false;
    props.onUndo();
  };
  useLayer({ id: "decision-hold", active: true, priority, onEscape, restoreFocus: false });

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
      ref={barRef}
      className="banner warn decision-hold"
      aria-label={t("decision.holdLabel")}
      data-testid="decision-hold"
      data-decision={entry.decision}
      data-candidate={entry.candidate}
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
