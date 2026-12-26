import React from "react";
import { Check, ChevronDown, ChevronRight, ShieldAlert, ShieldCheck, ShieldX, X } from "lucide-react";
import type { ApprovalDecision, ClientApprovalDecision } from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale, type MessageKey } from "../i18n/index.ts";
import { foldApprovals, toolKindText, type ApprovalView } from "../lib/approvals.ts";
import { PermissionList } from "./PermissionList.tsx";

type Props = {
  locale: Locale;
  approvals: ApprovalView[];
  busy: ReadonlySet<string>;
  connected: boolean;
  onDecide: (approvalId: string, decision: ClientApprovalDecision) => void;
};

const RECORD_KEY: Record<ApprovalDecision, MessageKey> = {
  "allow-once": "approval.recordAllowOnce",
  "allow-session": "approval.recordAllowSession",
  deny: "approval.recordDeny",
  revoked: "approval.recordRevoked",
};

function formatTime(iso: string | undefined, locale: Locale): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? new Date(ts).toLocaleTimeString(locale) : "";
}

/** In the mode full nobody allowed anything, so the record must not say that somebody did. */
const recordKey = (a: ApprovalView): MessageKey =>
  a.automatic === "full" ? "approval.recordFullMode" : RECORD_KEY[a.decision ?? "revoked"];

type RecordProps = { locale: Locale; approval: ApprovalView };

/** One decided approval. It is final, so a long chat need not draw it again when the list is read again. */
export const ApprovalRecord = React.memo(
  function ApprovalRecord({ locale, approval: a }: RecordProps) {
    const t = (k: MessageKey, v?: Record<string, string | number>) => translate(locale, k, v);
    const decision = a.decision ?? "revoked";
    const allowed = decision === "allow-once" || decision === "allow-session";
    const when = formatTime(a.decidedAt, locale);
    // The journal has a name for each event. The host made this decision (only the host revokes), so it must not look like a
    // click of the user.
    const by = a.automatic || decision === "revoked" ? undefined : a.decidedBy;
    return (
      <div
        className={`approval-record ${allowed ? "allowed" : "refused"}`}
        data-testid="approval-record"
        data-approval-id={a.approvalId}
        data-decision={decision}
      >
        {allowed ? <ShieldCheck size={12} /> : <ShieldX size={12} />}
        <span>
          <strong>{t(recordKey(a))}</strong>
          {": "}
          {t("inbox.approvalSummary", { tool: a.toolName, detail: a.summary })}
        </span>
        {(by || when) && (
          <span className="muted mono">
            {by && when ? t("approval.recordByAt", { actor: by, time: when }) : by || when}
          </span>
        )}
        {a.reason && <span className="muted">{a.reason}</span>}
        {a.narrowedBy && (
          <span className="muted" data-testid="approval-narrowed">
            {t("approval.recordPlanGate")}
          </span>
        )}
        <PermissionList t={t} permissions={a.permissions} environment={a.environment} />
      </div>
    );
  },
  (a, b) =>
    a.locale === b.locale &&
    a.approval.approvalId === b.approval.approvalId &&
    a.approval.decision === b.approval.decision,
);

/** Several automatic answers of the host as one line, which opens to the records themselves. */
export function ApprovalFold(props: {
  locale: Locale;
  approvals: ApprovalView[];
  open: boolean;
  onToggle: () => void;
}) {
  const id = React.useId();
  const t = (k: MessageKey, v?: Record<string, string | number>) => translate(props.locale, k, v);
  const Chevron = props.open ? ChevronDown : ChevronRight;
  return (
    <div className="approval-fold" data-testid="approval-fold" data-count={props.approvals.length}>
      <button
        type="button"
        id={id}
        className="ghost"
        aria-expanded={props.open}
        aria-controls={props.open ? `${id}-list` : undefined}
        onClick={props.onToggle}
      >
        <ShieldCheck size={12} />
        <span>
          <strong>
            {t("approval.foldTitle", { record: t(recordKey(props.approvals[0])), count: props.approvals.length })}
          </strong>{" "}
          <span className="muted">{t("approval.foldHint")}</span>
        </span>
        <Chevron size={12} />
      </button>
      {props.open && (
        // It scrolls in itself, so the button stays near however long the list is; the Tab key reaches it for that.
        <ul id={`${id}-list`} aria-labelledby={id} tabIndex={0}>
          {props.approvals.map(a => (
            <li key={a.approvalId}>
              <ApprovalRecord locale={props.locale} approval={a} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** UX-02/UX-05: a harness approval in the chat. The same host approval as in Needs you, with the same actions. */
export function InlineApprovals(props: Props) {
  const t = (k: MessageKey, v?: Record<string, string | number>) => translate(props.locale, k, v);
  // The open runs, by their first approval. Kept here and not in a run: while a decision is on its way, the request
  // between two runs is not listed, and the second run is gone for a moment.
  const [open, setOpen] = React.useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) =>
    setOpen(prev => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return (
    <>
      {foldApprovals(props.approvals).map(run => {
        const a = run[0];
        if (run.length > 1) {
          return (
            <ApprovalFold
              key={a.approvalId}
              locale={props.locale}
              approvals={run}
              open={open.has(a.approvalId)}
              onToggle={() => toggle(a.approvalId)}
            />
          );
        }
        if (!a.pending) return <ApprovalRecord key={a.approvalId} locale={props.locale} approval={a} />;
        const busy = props.busy.has(a.approvalId);
        const disabled = busy || !props.connected;
        const kind = toolKindText(t, a.toolKind);
        return (
          <section
            key={a.approvalId}
            className="inline-approval security-surface"
            aria-label={t("approval.inlineTitle")}
            data-testid="inline-approval"
            data-approval-id={a.approvalId}
          >
            <div className="inbox-heading">
              <strong className="row" style={{ gap: 6 }}>
                <ShieldAlert size={13} />
                <span>{t("approval.inlineTitle")}</span>
              </strong>
              <span className="pill danger">{t("inbox.priorityCritical")}</span>
              {a.permissionMode && <span className="pill mono">{a.permissionMode}</span>}
            </div>
            <div className="inline-approval-request">
              <span className="pill mono">{a.toolName}</span>
              <span className="inline-approval-summary">{a.summary}</span>
            </div>
            <PermissionList t={t} permissions={a.permissions} environment={a.environment} />
            {kind && (
              <div className="muted" style={{ fontSize: 11 }} data-testid="inline-approval-kind">
                {kind}
              </div>
            )}
            <div className="muted" style={{ fontSize: 11 }}>
              {t("approval.inlineHint")}
            </div>
            <div className="row" style={{ flexWrap: "wrap", gap: 4 }}>
              <button
                type="button"
                className="ok"
                disabled={disabled}
                data-testid={`inline-approval-allow-once-${a.approvalId}`}
                onClick={() => props.onDecide(a.approvalId, "allow-once")}
              >
                <Check size={12} />
                <span>{t("rail.allowOnce")}</span>
              </button>
              <button
                type="button"
                className="ghost"
                disabled={disabled}
                data-testid={`inline-approval-allow-session-${a.approvalId}`}
                onClick={() => props.onDecide(a.approvalId, "allow-session")}
              >
                <span>{t("rail.allowSession")}</span>
              </button>
              <button
                type="button"
                className="danger"
                disabled={disabled}
                data-testid={`inline-approval-deny-${a.approvalId}`}
                onClick={() => props.onDecide(a.approvalId, "deny")}
              >
                <X size={12} />
                <span>{t("rail.deny")}</span>
              </button>
            </div>
          </section>
        );
      })}
    </>
  );
}
