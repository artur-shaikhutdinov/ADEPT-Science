import React from "react";
import { Check, ShieldAlert, ShieldCheck, ShieldX, X } from "lucide-react";
import type { ApprovalDecision, ClientApprovalDecision } from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale, type MessageKey } from "../i18n/index.ts";
import { toolKindText, type ApprovalView } from "../lib/approvals.ts";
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

/** UX-02/UX-05: a harness approval in the chat. The same host approval as in Needs you, with the same actions. */
export function InlineApprovals(props: Props) {
  const t = (k: MessageKey, v?: Record<string, string | number>) => translate(props.locale, k, v);
  return (
    <>
      {props.approvals.map(a => {
        if (!a.pending) {
          const decision = a.decision ?? "revoked";
          const allowed = decision === "allow-once" || decision === "allow-session";
          const when = formatTime(a.decidedAt, props.locale);
          return (
            <div
              key={a.approvalId}
              className={`approval-record ${allowed ? "allowed" : "refused"}`}
              data-testid="approval-record"
              data-approval-id={a.approvalId}
              data-decision={decision}
            >
              {allowed ? <ShieldCheck size={12} /> : <ShieldX size={12} />}
              <span>
                <strong>{t(RECORD_KEY[decision])}</strong>
                {": "}
                {t("inbox.approvalSummary", { tool: a.toolName, detail: a.summary })}
              </span>
              {(a.decidedBy || when) && (
                <span className="muted mono">
                  {a.decidedBy && when
                    ? t("approval.recordByAt", { actor: a.decidedBy, time: when })
                    : a.decidedBy || when}
                </span>
              )}
              {a.reason && <span className="muted">{a.reason}</span>}
              <PermissionList t={t} permissions={a.permissions} />
            </div>
          );
        }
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
            <PermissionList t={t} permissions={a.permissions} />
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
