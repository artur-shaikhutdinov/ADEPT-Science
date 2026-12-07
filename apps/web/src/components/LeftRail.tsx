import React from "react";
import { AlertTriangle, Check, FolderOpen, Inbox, RefreshCw, ShieldAlert, TerminalSquare, X } from "lucide-react";
import type { ApprovalDecision, HarnessProfile, InboxItem } from "../../../../packages/contracts/src/index.ts";
import { translate, type Locale } from "../i18n/index.ts";

export type ProjectSummaryItem = {
  projectId: string;
  root: string;
  sequence: number;
  pendingInboxCount: number;
};

type Props = {
  locale: Locale;
  agentLang: Locale;
  manuscriptLang: Locale;
  projects: ProjectSummaryItem[];
  activeProjectId: string | null;
  inbox: InboxItem[];
  harnesses: HarnessProfile[];
  probeMap: Record<string, { cliStatus: string; authStatus: string }>;
  onSelectProject: (projectId: string) => void;
  onOpenProject: () => void;
  onDecideApproval: (projectId: string, approvalId: string, decision: ApprovalDecision) => void;
  onInspectInboxItem: (item: InboxItem) => void;
  onProbeHarnesses: () => void;
  onSetAgentLang: (loc: Locale) => void;
  onSetManuscriptLang: (loc: Locale) => void;
};

function baseName(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.at(-1) || p;
}

export function LeftRail(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) =>
    translate(props.locale, k, v);
  const [pendingApprovals, setPendingApprovals] = React.useState<Record<string, boolean>>({});

  const formatInboxSummary = (item: InboxItem): string => {
    if (item.summaryKey) {
      return t(item.summaryKey as Parameters<typeof translate>[1], item.summaryParams);
    }
    return item.summary || item.id;
  };

  return (
    <aside className="pane">
      <div className="pane-scroll">
        <section>
          <div className="section-header">
            <span>{t("rail.projects")}</span>
            <button className="ghost" onClick={props.onOpenProject} data-testid="btn-open-project">
              <FolderOpen size={13} />
              {t("rail.openProject")}
            </button>
          </div>
          {props.projects.map(p => (
            <button
              key={p.projectId}
              className={`list-item ${p.projectId === props.activeProjectId ? "active" : ""}`}
              onClick={() => props.onSelectProject(p.projectId)}
              data-testid={`project-item-${p.projectId}`}
            >
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {baseName(p.root)}
              </span>
              <span className="pill mono">{p.sequence}</span>
            </button>
          ))}
        </section>

        <section data-testid="needs-you-inbox">
          <div className="section-header">
            <span className="row">
              <Inbox size={12} />
              {t("rail.needsYou")}
            </span>
            <span className={`pill ${props.inbox.length ? "warn" : "ok"}`}>{props.inbox.length}</span>
          </div>
          {props.inbox.length === 0 ? (
            <p className="muted" style={{ margin: "4px 0" }}>
              {t("rail.inboxEmpty")}
            </p>
          ) : (
            props.inbox.map(item => {
              const rawApprovalId =
                item.kind === "approval"
                  ? String(item.payload?.approvalId || item.id.replace(/^approval:/, ""))
                  : "";
              const busyApproval = rawApprovalId ? Boolean(pendingApprovals[rawApprovalId]) : false;
              const triggerApproval = (decision: ApprovalDecision) => {
                if (!rawApprovalId || busyApproval) return;
                setPendingApprovals(prev => ({ ...prev, [rawApprovalId]: true }));
                props.onDecideApproval(item.projectId, rawApprovalId, decision);
              };
              return (
                <div
                  key={item.id}
                  className={item.kind === "approval" ? "inbox-card security-surface" : "inbox-card"}
                  data-testid={`inbox-item-${item.kind}`}
                >
                  <div className="row-between">
                    <span className={`pill ${item.kind === "approval" ? "danger" : "warn"}`}>
                      {item.kind === "approval" ? <ShieldAlert size={11} /> : <AlertTriangle size={11} />}
                      {item.kind === "approval" ? t("inbox.approvalScope") : item.kind}
                    </span>
                    {item.kind === "approval" && typeof item.payload?.permissionMode === "string" && (
                      <span className="pill mono">{String(item.payload.permissionMode)}</span>
                    )}
                  </div>
                  <div style={{ fontSize: 12 }}>{formatInboxSummary(item)}</div>
                  {item.kind === "approval" ? (
                    <div className="row" style={{ flexWrap: "wrap", gap: 4 }}>
                      <button
                        className="ok"
                        disabled={busyApproval}
                        data-testid={`approval-allow-once-${rawApprovalId}`}
                        onClick={() => triggerApproval("allow-once")}
                      >
                        <Check size={12} />
                        {t("rail.allowOnce")}
                      </button>
                      <button
                        className="ghost"
                        disabled={busyApproval}
                        data-testid={`approval-allow-session-${rawApprovalId}`}
                        onClick={() => triggerApproval("allow-session")}
                      >
                        {t("rail.allowSession")}
                      </button>
                      <button
                        className="danger"
                        disabled={busyApproval}
                        data-testid={`approval-deny-${rawApprovalId}`}
                        onClick={() => triggerApproval("deny")}
                      >
                        <X size={12} />
                        {t("rail.deny")}
                      </button>
                    </div>
                  ) : (
                    <button onClick={() => props.onInspectInboxItem(item)}>{t("rail.inspect")}</button>
                  )}
                </div>
              );
            })
          )}
        </section>

        <section>
          <div className="section-header">
            <span className="row">
              <TerminalSquare size={12} />
              {t("rail.harnesses")} ({props.harnesses.length})
            </span>
            <button className="ghost" onClick={props.onProbeHarnesses} data-testid="btn-probe-harnesses">
              <RefreshCw size={12} />
              {t("rail.probeAll")}
            </button>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {props.harnesses.map(h => {
              const pr = props.probeMap[h.id];
              const ok = pr?.cliStatus === "found" || pr?.cliStatus === "installed";
              return (
                <div key={h.id} className="row-between" style={{ fontSize: 12, padding: "2px 4px" }}>
                  <span>{h.name}</span>
                  <span className={`pill ${pr ? (ok ? "ok" : "warn") : ""}`}>
                    {pr ? pr.cliStatus : h.tier}
                  </span>
                </div>
              );
            })}
          </div>
        </section>

        <section>
          <div className="section-header">
            <span>{t("rail.languages")}</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12 }}>
            <div className="row-between">
              <span className="muted">{t("rail.langAgent")}</span>
              <div className="lang-group">
                <button
                  className={props.agentLang === "en" ? "active" : ""}
                  onClick={() => props.onSetAgentLang("en")}
                >
                  EN
                </button>
                <button
                  className={props.agentLang === "ru" ? "active" : ""}
                  onClick={() => props.onSetAgentLang("ru")}
                >
                  RU
                </button>
              </div>
            </div>
            <div className="row-between">
              <span className="muted">{t("rail.langManuscript")}</span>
              <div className="lang-group">
                <button
                  className={props.manuscriptLang === "en" ? "active" : ""}
                  onClick={() => props.onSetManuscriptLang("en")}
                >
                  EN
                </button>
                <button
                  className={props.manuscriptLang === "ru" ? "active" : ""}
                  onClick={() => props.onSetManuscriptLang("ru")}
                >
                  RU
                </button>
              </div>
            </div>
          </div>
        </section>
      </div>
    </aside>
  );
}
