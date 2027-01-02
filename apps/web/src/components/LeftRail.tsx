import React from "react";
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  Check,
  CheckCircle2,
  Download,
  FolderOpen,
  Inbox,
  MessageSquarePlus,
  Moon,
  Pin,
  RotateCcw,
  Settings,
  ShieldAlert,
  Sun,
  Upload,
  X,
} from "lucide-react";
import {
  requestedEnvironmentOf,
  requestedPermissionsOf,
  type ClientApprovalDecision,
  type ClientOutboxEntry,
  type InboxItem,
  type ResearchThread,
  type SampleKind,
  type ThreadTriageBucket,
} from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { chatTitle } from "../lib/chatTitle.ts";
import { inboxApprovalId, toolKindText } from "../lib/approvals.ts";
import { outboxText, retryText } from "../lib/decisionText.ts";
import { PermissionList } from "./PermissionList.tsx";
import { formatProjectDisplayName } from "../lib/projectDisplay.ts";

export type ProjectSummaryItem = {
  projectId: string;
  root: string;
  sampleKind?: SampleKind;
  sequence: number;
  pendingInboxCount: number;
  trusted?: boolean;
  readOnly?: boolean;
  readOnlyReason?: "EXTERNAL_DATA_MISSING";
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
  outbox: ClientOutboxEntry[];
  connected: boolean;
  lastSyncedAt: string | null;
  onRetryOutbox: (entry: ClientOutboxEntry) => void;
  onSelectProject: (projectId: string) => void;
  onOpenProject: () => void;
  onImportArchive: () => void;
  onExportArchive: (projectId: string) => void;
  /** Closes a project in the host (FUN-03): it leaves the reopen set and stays in recents. */
  onCloseProject: (projectId: string) => void;
  onSelectThread: (threadId: string) => void;
  onCreateThread: () => void;
  onSetThreadTriage: (threadId: string, triage: ThreadTriageBucket) => void;
  onArchiveThread: (threadId: string) => void;
  onUndoArchive: () => void;
  /** Approvals being decided, `projectId::approvalId`; shared with the chat card. */
  approvalBusy: ReadonlySet<string>;
  onDecideApproval: (projectId: string, approvalId: string, decision: ClientApprovalDecision) => void;
  onInspectInboxItem: (item: InboxItem) => void;
  onOpenSettings: () => void;
  onSetLocale: (loc: Locale) => void;
  onToggleTheme: () => void;
  onCloseOverlay?: () => void;
};

export function LeftRail(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate(props.locale, k, v);
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  const inboxSectionRef = React.useRef<HTMLElement>(null);

  React.useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const formatWaitTime = (iso?: string): string => {
    if (!iso) return t("inbox.waitNoData");
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return t("inbox.waitNoData");
    const diffMin = Math.max(0, Math.floor((nowMs - ts) / 60_000));
    if (diffMin < 1) return t("inbox.waitJustNow");
    if (diffMin < 60) return t("inbox.waitMinutes", { m: diffMin });
    return t("inbox.waitHours", { h: Math.floor(diffMin / 60) });
  };

  const totalNeedsYouCount = props.inbox.length + props.outbox.length;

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
                onClick={props.onImportArchive}
                title={t("transfer.railImportProject")}
                aria-label={t("transfer.railImportProject")}
                data-testid="btn-import-archive"
              >
                <Upload size={13} />
              </button>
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
          {props.projects.map(p => {
            const name = formatProjectDisplayName(t, p.root, props.projects);
            const closeLabel = t("rail.closeProject", { name });
            return (
              <div
                key={p.projectId}
                className={`list-item thread-row ${p.projectId === props.activeProjectId ? "active" : ""}`}
                data-testid={`project-item-${p.projectId}`}
              >
                <button
                  type="button"
                  className="ghost thread-select-btn"
                  onClick={() => props.onSelectProject(p.projectId)}
                  title={p.root}
                  data-testid={`project-select-${p.projectId}`}
                >
                  <span className="thread-title">{name}</span>
                  {p.readOnly && (
                    <span className="pill warn" data-testid={`project-readonly-${p.projectId}`}>
                      {t("transfer.readOnlyBadge")}
                    </span>
                  )}
                  <span className="pill mono">{p.sequence}</span>
                </button>
                <div className="thread-actions">
                  <button
                    type="button"
                    className="ghost icon-only"
                    title={t("transfer.railExportProject", { name })}
                    aria-label={t("transfer.railExportProject", { name })}
                    onClick={() => props.onExportArchive(p.projectId)}
                    data-testid={`project-export-${p.projectId}`}
                  >
                    <Download size={11} />
                  </button>
                  <button
                    type="button"
                    className="ghost icon-only"
                    title={closeLabel}
                    aria-label={closeLabel}
                    onClick={() => props.onCloseProject(p.projectId)}
                    data-testid={`project-close-${p.projectId}`}
                  >
                    <X size={11} />
                  </button>
                </div>
              </div>
            );
          })}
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
            <div
              className="banner info"
              style={{ padding: "5px 7px", fontSize: 11, marginBottom: 4 }}
              data-testid="undo-archive-banner"
            >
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
                <div className="triage-group-label">
                  {t(`threads.bucket.${bucket}` as Parameters<typeof translate>[1])}
                </div>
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
                      <span className="thread-title">{chatTitle(t, th)}</span>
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
                        onClick={() =>
                          props.onSetThreadTriage(th.threadId, th.triage === "pinned" ? "active" : "pinned")
                        }
                      >
                        <Pin size={11} />
                      </button>
                      <button
                        type="button"
                        className="ghost icon-only"
                        title={t("threads.settle")}
                        aria-label={t("threads.settle")}
                        onClick={() =>
                          props.onSetThreadTriage(th.threadId, th.triage === "settled" ? "active" : "settled")
                        }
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

        <section data-testid="needs-you-inbox" ref={inboxSectionRef}>
          <div className="section-header">
            <span className="row">
              <Inbox size={12} />
              <span>{t("rail.needsYou")}</span>
            </span>
            <span className={`pill ${totalNeedsYouCount ? "warn" : "ok"}`} data-testid="needs-you-count">
              {totalNeedsYouCount}
            </span>
          </div>
          {!props.connected && (
            <div
              className="banner warn"
              style={{ padding: "5px 7px", fontSize: 11, marginBottom: 4 }}
              data-testid="inbox-offline-banner"
            >
              <span>
                {t("inbox.offlineLastSync", {
                  time: props.lastSyncedAt ? new Date(props.lastSyncedAt).toLocaleTimeString() : t("inbox.waitNoData"),
                })}
              </span>
            </div>
          )}
          {props.outbox.map(entry => (
            <div key={`outbox-${entry.requestId}`} className="inbox-card" data-testid="inbox-item-outbox">
              <div className="row-between">
                <span className="pill warn">{t("inbox.outboxPendingBadge")}</span>
                <span className="pill mono">{entry.candidate}</span>
              </div>
              <div style={{ fontSize: 11.5 }}>{outboxText(t, entry, entry.requestId.slice(0, 8))}</div>
              <button type="button" disabled={!props.connected} onClick={() => props.onRetryOutbox(entry)}>
                <RotateCcw size={11} />
                <span>{retryText(t, entry)}</span>
              </button>
            </div>
          ))}
          {totalNeedsYouCount === 0 ? (
            <p className="muted" style={{ margin: "4px 4px", fontSize: 12 }}>
              {t("rail.inboxEmpty")}
            </p>
          ) : (
            props.inbox.map((item, idx) => {
              const rawApprovalId = item.kind === "approval" ? inboxApprovalId(item) : "";
              const approvalKey = rawApprovalId ? `${item.projectId}::${rawApprovalId}` : "";
              const busyApproval = approvalKey ? props.approvalBusy.has(approvalKey) : false;
              const focusNextCard = () => {
                setTimeout(() => {
                  const cards = inboxSectionRef.current?.querySelectorAll<HTMLElement>("[data-inbox-card]");
                  const nextEl = cards?.[Math.min(idx, Math.max(0, (cards?.length ?? 1) - 1))];
                  nextEl?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
                }, 40);
              };
              const triggerApproval = (decision: ClientApprovalDecision) => {
                if (!rawApprovalId || !approvalKey || busyApproval) return;
                props.onDecideApproval(item.projectId, rawApprovalId, decision);
                focusNextCard();
              };
              const projObj = props.projects.find(p => p.projectId === item.projectId);
              const projBadge = projObj
                ? formatProjectDisplayName(t, projObj.root, props.projects)
                : item.projectId.slice(0, 8);
              const priority =
                item.priority ??
                (item.kind === "approval" ? "critical" : item.kind === "objection" ? "high" : "normal");
              const priorityLabel =
                priority === "critical"
                  ? t("inbox.priorityCritical")
                  : priority === "high"
                    ? t("inbox.priorityHigh")
                    : t("inbox.priorityNormal");
              const consequenceText = item.consequenceKey
                ? t(item.consequenceKey as Parameters<typeof translate>[1], item.consequenceParams)
                : "";
              const kind = item.kind === "approval" ? toolKindText(t, item.payload?.toolKind) : null;
              return (
                <div
                  key={item.id}
                  data-inbox-card="true"
                  data-paper-group={item.kind === "manuscript" ? String(item.payload.group) : undefined}
                  className={item.kind === "approval" ? "inbox-card security-surface" : "inbox-card"}
                  data-testid={`inbox-item-${item.kind}`}
                >
                  <div className="inbox-heading">
                    <span
                      className={`pill ${priority === "critical" ? "danger" : priority === "high" ? "warn" : "accent"}`}
                    >
                      {item.kind === "approval" ? <ShieldAlert size={11} /> : <AlertTriangle size={11} />}
                      <span>{item.kind === "manuscript" ? t("inbox.paper.label") : priorityLabel}</span>
                    </span>
                    {item.createdAt && (
                      <span className="muted mono" style={{ fontSize: 10.5 }} data-testid="inbox-wait-time">
                        {formatWaitTime(item.createdAt)}
                      </span>
                    )}
                    <span
                      className="pill mono inbox-project"
                      title={projObj?.root || item.projectId}
                      data-testid="inbox-project-badge"
                    >
                      {projBadge}
                    </span>
                  </div>
                  {(item.targetAttemptId || typeof item.payload?.bindingId === "string") && (
                    <div className="row" style={{ gap: 4 }}>
                      {typeof item.payload?.bindingId === "string" && (
                        <span className="pill mono" style={{ fontSize: 10 }}>
                          {String(item.payload.bindingId)}
                        </span>
                      )}
                      {item.targetAttemptId && (
                        <span className="pill accent mono" style={{ fontSize: 10 }}>
                          {item.targetAttemptId}
                        </span>
                      )}
                    </div>
                  )}
                  {item.kind === "approval" && typeof item.payload?.permissionMode === "string" && (
                    <div className="row">
                      <span className="pill mono">{String(item.payload.permissionMode)}</span>
                    </div>
                  )}
                  <div style={{ fontSize: 12 }}>{formatInboxSummary(item)}</div>
                  {item.kind === "approval" && (
                    <PermissionList
                      t={t}
                      permissions={requestedPermissionsOf(item.payload?.permissions)}
                      environment={requestedEnvironmentOf(item.payload?.environment)}
                    />
                  )}
                  {kind && (
                    <div className="muted" style={{ fontSize: 11 }} data-testid="inbox-approval-kind">
                      {kind}
                    </div>
                  )}
                  {consequenceText && (
                    <div className="muted" style={{ fontSize: 11 }} data-testid="inbox-consequence">
                      {consequenceText}
                    </div>
                  )}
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
