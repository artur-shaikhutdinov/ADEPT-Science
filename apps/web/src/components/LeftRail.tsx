import React from "react";
import { AlertTriangle, Check, FolderOpen, Inbox, RefreshCw, TerminalSquare, X } from "lucide-react";
import type { HarnessProfile, InboxItem } from "../../../../packages/contracts/src/index.ts";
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
  onDecideApproval: (projectId: string, approvalId: string, decision: "approved" | "denied") => void;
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
            props.inbox.map(item => (
              <div key={item.id} className="inbox-card" data-testid={`inbox-item-${item.kind}`}>
                <div className="row-between">
                  <span className={`pill ${item.kind === "failed-check" ? "danger" : "warn"}`}>
                    <AlertTriangle size={11} />
                    {item.kind}
                  </span>
                </div>
                <div style={{ fontSize: 12 }}>{(item as any).summary || (item as any).title || item.id}</div>
                {item.kind === "approval" ? (
                  <div className="row">
                    <button
                      className="ok"
                      onClick={() => props.onDecideApproval(item.projectId, item.id, "approved")}
                    >
                      <Check size={12} />
                      {t("rail.approve")}
                    </button>
                    <button
                      className="danger"
                      onClick={() => props.onDecideApproval(item.projectId, item.id, "denied")}
                    >
                      <X size={12} />
                      {t("rail.deny")}
                    </button>
                  </div>
                ) : (
                  <button onClick={() => props.onInspectInboxItem(item)}>{t("rail.inspect")}</button>
                )}
              </div>
            ))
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
