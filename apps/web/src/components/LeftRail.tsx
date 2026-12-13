import React from "react";
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  Check,
  CheckCircle2,
  FolderOpen,
  Inbox,
  MessageSquarePlus,
  Moon,
  Pin,
  RotateCcw,
  Settings,
  ShieldAlert,
  Sun,
  X,
} from "lucide-react";
import type {
  ApprovalDecision,
  InboxItem,
  ResearchThread,
  ThreadTriageBucket,
} from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { formatProjectDisplayName } from "../lib/projectDisplay.ts";

export type ProjectSummaryItem = {
  projectId: string;
  root: string;
  sequence: number;
  pendingInboxCount: number;
};

type Props = {
  locale: Locale;
  theme: "dark" | "light";
  width: number;
  isOverlay: boolean;
  isFullscreen?: boolean;
  projects: ProjectSummaryItem[];
  activeProjectId: string | null;
  threads: ResearchThread[];
  activeThreadId: string | null;
  undoArchived: { threadId: string; title: string; prevTriage: ThreadTriageBucket } | null;
  inbox: InboxItem[];
  onSelectProject: (projectId: string) => void;
  onOpenProject: () => void;
  onSelectThread: (threadId: string) => void;
  onCreateThread: () => void;
  onSetThreadTriage: (threadId: string, triage: ThreadTriageBucket) => void;
  onArchiveThread: (threadId: string) => void;
  onUndoArchive: () => void;
  onDecideApproval: (projectId: string, approvalId: string, decision: ApprovalDecision) => void;
  onInspectInboxItem: (item: InboxItem) => void;
  onOpenSettings: () => void;
  onSetLocale: (loc: Locale) => void;
  onToggleTheme: () => void;
  onCloseOverlay?: () => void;
};



export function LeftRail(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) =>
    translate(props.locale, k, v);
  const [pendingApprovals, setPendingApprovals] = React.useState<Record<string, boolean>>({});

  const formatInboxSummary = (item: InboxItem): string => {
    if (item.summaryKey) {
      const params = item.summaryParams ? { ...item.summaryParams } : undefined;
      if (params && typeof params.freshness === "string") {
        const f = params.freshness.toLowerCase();
        if (f === "current") params.freshness = t("inspector.freshnessCurrent");
        else if (f === "stale") params.freshness = t("inspector.freshnessStale");
      }
      return t(item.summaryKey as Parameters<typeof translate>[1], params);
    }
    return item.summary || item.id;
  };

  return (
    <aside
      className={`pane left-pane ${props.isFullscreen ? "pane-fullscreen-left" : props.isOverlay ? "pane-overlay-left" : ""}`}
      style={props.isOverlay || props.isFullscreen ? undefined : { width: props.width }}
      data-testid="left-rail"
    >
      <div className="pane-scroll">
        <section>
          <div className="section-header">
            <div className="row" style={{ gap: 6 }}>
              {props.isFullscreen && props.onCloseOverlay && (
                <button
                  type="button"
                  className="ghost"
                  style={{ padding: "2px 6px", fontSize: 11.5 }}
                  onClick={props.onCloseOverlay}
                  data-testid="overlay-back-btn"
                >
                  <ArrowLeft size={12} />
                  <span>{t("overlay.back")}</span>
                </button>
              )}
              <span>{t("rail.projects")}</span>
            </div>
            <div className="row" style={{ gap: 2 }}>
              <button
                type="button"
                className="ghost icon-only"
                onClick={props.onOpenProject}
                title={t("rail.openProject")}
                aria-label={t("rail.openProject")}
                data-testid="btn-open-project"
              >
                <FolderOpen size={13} />
              </button>
              {props.isOverlay && !props.isFullscreen && props.onCloseOverlay && (
                <button
                  type="button"
                  className="ghost icon-only"
                  onClick={props.onCloseOverlay}
                  aria-label={t("overlay.back")}
                  data-testid="overlay-back-btn"
                >
                  <X size={13} />
                </button>
              )}
            </div>
          </div>
          {props.projects.map(p => (
            <button
              key={p.projectId}
              type="button"
              className={`list-item ${p.projectId === props.activeProjectId ? "active" : ""}`}
              onClick={() => props.onSelectProject(p.projectId)}
              title={p.root}
              data-testid={`project-item-${p.projectId}`}
            >
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {formatProjectDisplayName(p.root, props.projects)}
              </span>
              <span className="pill mono">{p.sequence}</span>
            </button>
          ))}
        </section>

        <section data-testid="thread-triage-sidebar">
          <div className="section-header">
            <span>{t("threads.title")}</span>
            <button
              type="button"
              className="ghost icon-only"
              onClick={props.onCreateThread}
              data-testid="btn-new-thread"
              title={`${t("threads.new")} (Ctrl+N)`}
              aria-label={t("threads.new")}
            >
              <MessageSquarePlus size={13} />
            </button>
          </div>
          {props.undoArchived && (
            <div className="banner info" style={{ padding: "5px 7px", fontSize: 11, marginBottom: 4 }} data-testid="undo-archive-banner">
              <span>{t("threads.archivedNotice", { title: props.undoArchived.title })}</span>
              <button type="button" className="ghost" onClick={props.onUndoArchive} data-testid="btn-undo-archive">
                <RotateCcw size={11} />
                <span>{t("threads.undo")}</span>
              </button>
            </div>
          )}
          {(["pinned", "active", "working", "settled"] as const).map(bucket => {
            const list = props.threads.filter(th => th.triage === bucket);
            if (list.length === 0) return null;
            return (
              <div key={bucket} className="triage-group" data-testid={`triage-bucket-${bucket}`}>
                <div className="triage-group-label">{t(`threads.bucket.${bucket}` as Parameters<typeof translate>[1])}</div>
                {list.map(th => (
                  <div
                    key={th.threadId}
                    className={`list-item thread-row ${th.threadId === props.activeThreadId ? "active" : ""}`}
                    data-testid={`thread-item-${th.threadId}`}
                  >
                    <button
                      type="button"
                      className="ghost thread-select-btn"
                      onClick={() => props.onSelectThread(th.threadId)}
                    >
                      <span className="thread-title">{th.title}</span>
                      <span className="muted mono" style={{ fontSize: 10.5 }}>
                        {th.items.length}
                      </span>
                    </button>
                    <div className="thread-actions">
                      <button
                        type="button"
                        className="ghost icon-only"
                        title={t("threads.pin")}
                        aria-label={t("threads.pin")}
                        onClick={() => props.onSetThreadTriage(th.threadId, th.triage === "pinned" ? "active" : "pinned")}
                      >
                        <Pin size={11} />
                      </button>
                      <button
                        type="button"
                        className="ghost icon-only"
                        title={t("threads.settle")}
                        aria-label={t("threads.settle")}
                        onClick={() => props.onSetThreadTriage(th.threadId, th.triage === "settled" ? "active" : "settled")}
                      >
                        <CheckCircle2 size={11} />
                      </button>
                      <button
                        type="button"
                        className="ghost icon-only"
                        title={t("threads.archive")}
                        aria-label={t("threads.archive")}
                        onClick={() => props.onArchiveThread(th.threadId)}
                      >
                        <Archive size={11} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            );
          })}
        </section>

        <section data-testid="needs-you-inbox">
          <div className="section-header">
            <span className="row">
              <Inbox size={12} />
              <span>{t("rail.needsYou")}</span>
            </span>
            <span className={`pill ${props.inbox.length ? "warn" : "ok"}`}>{props.inbox.length}</span>
          </div>
          {props.inbox.length === 0 ? (
            <p className="muted" style={{ margin: "4px 4px", fontSize: 12 }}>
              {t("rail.inboxEmpty")}
            </p>
          ) : (
            props.inbox.map(item => {
              const rawApprovalId =
                item.kind === "approval"
                  ? String(item.payload?.approvalId || item.id.replace(/^[^:]+::approval:/, "").replace(/^approval:/, ""))
                  : "";
              const approvalKey = rawApprovalId ? `${item.projectId}::${rawApprovalId}` : "";
              const busyApproval = approvalKey ? Boolean(pendingApprovals[approvalKey]) : false;
              const triggerApproval = (decision: ApprovalDecision) => {
                if (!rawApprovalId || !approvalKey || busyApproval) return;
                setPendingApprovals(prev => ({ ...prev, [approvalKey]: true }));
                props.onDecideApproval(item.projectId, rawApprovalId, decision);
              };
              const projObj = props.projects.find(p => p.projectId === item.projectId);
              const projBadge = projObj
                ? formatProjectDisplayName(projObj.root, props.projects)
                : item.projectId.slice(0, 8);
              const kindLabel =
                item.kind === "approval"
                  ? t("inbox.approvalScope")
                  : item.kind === "objection"
                    ? t("inbox.kindObjection")
                    : t("inbox.kindReview");
              return (
                <div
                  key={item.id}
                  className={item.kind === "approval" ? "inbox-card security-surface" : "inbox-card"}
                  data-testid={`inbox-item-${item.kind}`}
                >
                  <div className="row-between">
                    <span className={`pill ${item.kind === "approval" ? "danger" : "warn"}`}>
                      {item.kind === "approval" ? <ShieldAlert size={11} /> : <AlertTriangle size={11} />}
                      <span>{kindLabel}</span>
                    </span>
                    <span className="pill mono" title={projObj?.root || item.projectId} data-testid="inbox-project-badge">
                      {projBadge}
                    </span>
                  </div>
                  {item.kind === "approval" && typeof item.payload?.permissionMode === "string" && (
                    <div className="row">
                      <span className="pill mono">{String(item.payload.permissionMode)}</span>
                    </div>
                  )}
                  <div style={{ fontSize: 12 }}>{formatInboxSummary(item)}</div>
                  {item.kind === "approval" ? (
                    <div className="row" style={{ flexWrap: "wrap", gap: 4 }}>
                      <button
                        type="button"
                        className="ok"
                        disabled={busyApproval}
                        data-testid={`approval-allow-once-${rawApprovalId}`}
                        onClick={() => triggerApproval("allow-once")}
                      >
                        <Check size={12} />
                        <span>{t("rail.allowOnce")}</span>
                      </button>
                      <button
                        type="button"
                        className="ghost"
                        disabled={busyApproval}
                        data-testid={`approval-allow-session-${rawApprovalId}`}
                        onClick={() => triggerApproval("allow-session")}
                      >
                        <span>{t("rail.allowSession")}</span>
                      </button>
                      <button
                        type="button"
                        className="danger"
                        disabled={busyApproval}
                        data-testid={`approval-deny-${rawApprovalId}`}
                        onClick={() => triggerApproval("deny")}
                      >
                        <X size={12} />
                        <span>{t("rail.deny")}</span>
                      </button>
                    </div>
                  ) : (
                    <button type="button" onClick={() => props.onInspectInboxItem(item)}>
                      <span>{t("rail.inspect")}</span>
                    </button>
                  )}
                </div>
              );
            })
          )}
        </section>
      </div>

      {/* T3-style compact bottom utility strip */}
      <div className="sidebar-footer" data-testid="sidebar-footer">
        <button
          type="button"
          className="ghost"
          style={{ padding: "4px 7px", fontSize: 12 }}
          onClick={props.onOpenSettings}
          title={`${t("settings.openSettings")} (Ctrl+,)`}
          data-testid="btn-open-settings"
        >
          <Settings size={14} />
          <span>{t("settings.openSettings")}</span>
        </button>

        <div className="row-nowrap" style={{ gap: 5 }}>
          <div className="lang-group" data-testid="lang-toggle">
            <button
              type="button"
              className={props.locale === "en" ? "active" : ""}
              onClick={() => props.onSetLocale("en")}
              data-testid="lang-en"
            >
              EN
            </button>
            <button
              type="button"
              className={props.locale === "ru" ? "active" : ""}
              onClick={() => props.onSetLocale("ru")}
              data-testid="lang-ru"
            >
              RU
            </button>
          </div>
          <button
            type="button"
            className="ghost icon-only"
            onClick={props.onToggleTheme}
            data-testid="theme-toggle"
            title={t("palette.toggleTheme")}
            aria-label={t("palette.toggleTheme")}
          >
            {props.theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
          </button>
        </div>
      </div>
    </aside>
  );
}
