import { GalleryButton } from "./ScientificWorkspace.tsx";
import React from "react";
import {
  AlertTriangle,
  Atom,
  CheckCircle2,
  ClipboardList,
  Download,
  FolderOpen,
  Loader2,
  MessageSquarePlus,
  Quote,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Upload,
  X,
  XCircle,
} from "lucide-react";
import type {
  ClientApprovalDecision,
  HarnessModelsResult,
  HarnessProfile,
  HostRecentProject,
  ModelProvenance,
  PermissionMode,
  QueuedTurnItem,
  SampleKind,
  ThreadMessageItem,
  WorkspaceFileEntry,
} from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";
import { repeatedModelWarnings } from "../lib/turnCards.ts";
import { placeApprovals, type ApprovalView } from "../lib/approvals.ts";
import { ComposerIsland, type ComposerMode } from "./ComposerIsland.tsx";
import type { HarnessProbeSummary } from "./SettingsView.tsx";
import { SampleOpenStatus } from "./SampleOpenStatus.tsx";
import { projectBaseName, SAMPLE_NAMES } from "../lib/projectDisplay.ts";
import type { SampleOpening } from "../lib/sampleProgress.ts";
import { TURN_ERROR_HINTS } from "../lib/startError.ts";
import { InlineApprovals } from "./InlineApproval.tsx";
import type { ProjectSummaryItem } from "./LeftRail.tsx";
import { MathBlock } from "./MathBlock.tsx";
import { QueuedMessage } from "./QueuedMessage.tsx";
import type { ReasoningEffort, SpeedMode } from "./ModelPicker.tsx";
import { RichMessageBody } from "./RichMessageBody.tsx";

export type WorkbenchItem = ThreadMessageItem;

type Props = {
  locale: Locale;
  projects: ProjectSummaryItem[];
  /** Host recents (FUN-03), most recently used first, including closed projects. */
  recentProjects: HostRecentProject[];
  worktreeId?: string;
  exitWorktree?: () => void;
  activeProjectId: string | null;
  harnesses: HarnessProfile[];
  probeMap: Record<string, HarnessProbeSummary>;
  modelsByProfile: Record<string, HarnessModelsResult>;
  loadingProfileId: string | null;
  selectedHarness: string;
  reviewerHarness: string;
  modelPin: string;
  reasoning: ReasoningEffort;
  speed: SpeedMode;
  mode: ComposerMode;
  permissionMode: PermissionMode;
  maxPermissionCeiling?: PermissionMode;
  planGatePolicyEnabled?: boolean;
  agreePlanFirst?: boolean;
  onToggleAgreePlanFirst?: (v: boolean) => void;
  prompt: string;
  draftStash: string[];
  promptHistory: string[];
  attempts: Array<{ id: string; status?: string; published?: boolean; freshness?: string; review?: string | null }>;
  bindingId: string;
  workspaceFiles: WorkspaceFileEntry[];
  searchOpen: boolean;
  searchQuery: string;
  sendingTurn: boolean;
  /** A message of the composer is on its way to the running turn, or waits for the agent to start. */
  followUp?: "starting" | "sending";
  busy: boolean;
  /** UX-01 (#80): the tutorial sample being opened; disables the other tutorial Open buttons, not the rest. */
  sampleOpening?: SampleOpening | null;
  connected: boolean;
  openModelPickerSeq?: number;
  items: WorkbenchItem[];
  /** The messages of this chat that wait for the end of the running turn. */
  waiting: QueuedTurnItem[];
  /** The chats of the project that was just opened are not known yet. */
  loading: boolean;
  /** Approvals of the active thread (UX-02): pending ones with actions, decided ones as records. */
  approvals: ApprovalView[];
  approvalBusy: ReadonlySet<string>;
  onDecideApproval: (approvalId: string, decision: ClientApprovalDecision) => void;
  onSelectProject: (projectId: string) => void;
  onOpenProject: () => void;
  onImportArchive: () => void;
  onExportArchive: () => void;
  /** Selects an open recent, or reopens a closed one (it must still exist). */
  onOpenRecent: (entry: HostRecentProject) => void;
  onCreateThread: () => void;
  onOpenSampleProject: () => void;
  onLoadModels: (profileId: string, refresh?: boolean) => void;
  onSelectModel: (harnessId: string, modelPin: string) => void;
  onSelectReviewerHarness: (id: string) => void;
  onChangeReasoning: (r: ReasoningEffort) => void;
  onChangeSpeed: (s: SpeedMode) => void;
  onChangeMode: (m: ComposerMode) => void;
  onChangePermissionMode: (p: PermissionMode) => void;
  onChangePrompt: (v: string) => void;
  onStashDraft: () => void;
  onRestoreDraft: (index: number) => void;
  onChangeSearchQuery: (q: string) => void;
  onCloseSearch: () => void;
  onSendTurn: () => void;
  onQueueTurn: () => void;
  onSteerTurn: () => void;
  onCancelTurn: () => void;
  onUnqueueTurn: (item: QueuedTurnItem) => void;
  onRetryTurn: (retryContext: NonNullable<WorkbenchItem["retryContext"]>) => void;
  onSwitchModel: () => void;
  onApprovePlan: (planId: string) => void;
  onRejectPlan: (planId: string) => void;
  onRevisePlan: (planId: string, steps: Array<{ id: string; description: string }>, summary?: string) => void;
  openImport: () => void;
  openSkills: () => void;
  onQuickOscillator: () => void;
  onQuickChecks: () => void;
  onQuickCrossReview: () => void;
  onVerifyStore: () => void;
  onOpenEvidence: (attemptId: string) => void;
};

/** How many host recents the welcome screen lists. */
const RECENT_LIMIT = 8;

export function CenterStage(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate(props.locale, k, v);
  const openingKind = props.sampleOpening?.kind ?? null;
  // UX-01 (#80): the button of the sample that is opening stays focusable (aria-disabled; App ignores a second open),
  // the others are disabled and say why.
  const sampleButton = (kind: SampleKind) => {
    const opening = openingKind === kind;
    return {
      opening,
      disabled: !opening && (props.busy || !props.connected || openingKind !== null),
      title: openingKind !== null && !opening ? t("welcome.sampleBlocked") : undefined,
    };
  };
  const oscillatorButton = sampleButton("oscillator");

  const streamRef = React.useRef<HTMLDivElement>(null);
  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  const searchInputRef = React.useRef<HTMLInputElement>(null);
  const [now, setNow] = React.useState(() => Date.now());
  const [selectionPopup, setSelectionPopup] = React.useState<{ text: string; top: number; left: number } | null>(null);
  const [unreadCount, setUnreadCount] = React.useState(0);
  const [editingPlanId, setEditingPlanId] = React.useState<string | null>(null);
  const [editingPlanText, setEditingPlanText] = React.useState("");
  const stickToBottomRef = React.useRef(true);
  const prevItemCountRef = React.useRef(props.items.length);

  const hasActiveTurn = props.items.some(i => i.status === "thinking" || i.status === "streaming");
  const placedApprovals = React.useMemo(
    () => placeApprovals(props.items, props.approvals),
    [props.items, props.approvals],
  );
  const renderApprovals = (approvals: ApprovalView[]) => (
    <InlineApprovals
      locale={props.locale}
      approvals={approvals}
      busy={props.approvalBusy}
      connected={props.connected}
      onDecide={props.onDecideApproval}
    />
  );

  // 2-step Escape ladder for ThreadFindBar via LayerStack: clear query first, then close bar.
  useLayer({
    id: "thread-search-bar",
    active: props.searchOpen,
    priority: LAYER_PRIORITY.SEARCH,
    onEscape: () => {
      if (props.searchQuery.trim().length > 0) {
        props.onChangeSearchQuery("");
      } else {
        props.onCloseSearch();
      }
    },
  });

  React.useEffect(() => {
    if (!hasActiveTurn) return;
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [hasActiveTurn]);

  React.useEffect(() => {
    if (props.searchOpen) {
      setTimeout(() => searchInputRef.current?.focus(), 0);
    }
  }, [props.searchOpen]);

  React.useEffect(() => {
    const el = streamRef.current;
    const added = props.items.length - prevItemCountRef.current;
    prevItemCountRef.current = props.items.length;
    if (el && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      if (unreadCount > 0) setUnreadCount(0);
    } else if (added > 0) {
      setUnreadCount(c => c + added);
    }
  }, [props.items, props.waiting]);

  const handleStreamScroll = () => {
    const el = streamRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distFromBottom < 80;
    if (stickToBottomRef.current && unreadCount > 0) {
      setUnreadCount(0);
    }
  };

  const handleStreamMouseUp = () => {
    const sel = window.getSelection();
    const text = sel?.toString().trim() ?? "";
    if (!text || text.length < 3 || !streamRef.current) {
      setSelectionPopup(null);
      return;
    }
    const range = sel!.rangeCount > 0 ? sel!.getRangeAt(0) : null;
    if (!range || !streamRef.current.contains(range.commonAncestorContainer)) {
      setSelectionPopup(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    setSelectionPopup({
      text: text.slice(0, 400),
      top: Math.max(54, rect.top - 36),
      left: Math.max(16, Math.min(rect.left, window.innerWidth - 260)),
    });
  };

  const resolveTitle = (it: WorkbenchItem) =>
    it.titleKey ? t(it.titleKey as Parameters<typeof translate>[1], it.titleParams) : it.title;
  const resolveBody = (it: WorkbenchItem) =>
    it.bodyKey ? t(it.bodyKey as Parameters<typeof translate>[1], it.bodyParams) : it.body;
  const resolveMeta = (it: WorkbenchItem) =>
    it.metaKey ? t(it.metaKey as Parameters<typeof translate>[1], it.metaParams) : it.meta;

  const modelStatus = ({ verified }: ModelProvenance) =>
    verified ? t("center.modelVerified") : t("center.modelUnverified");

  const searchQ = props.searchQuery.trim().toLowerCase();
  const visibleItems = searchQ
    ? props.items.filter(it => {
        const dt = resolveTitle(it).toLowerCase();
        const db = resolveBody(it).toLowerCase();
        return (
          dt.includes(searchQ) ||
          db.includes(searchQ) ||
          it.title.toLowerCase().includes(searchQ) ||
          it.body.toLowerCase().includes(searchQ)
        );
      })
    : props.items;
  const saidAlready = repeatedModelWarnings(visibleItems);
  const visibleWaiting = searchQ
    ? props.waiting.filter(it => it.prompt.toLowerCase().includes(searchQ))
    : props.waiting;

  return (
    <main className="pane center-pane">
      {props.searchOpen && (
        <div className="thread-search-bar" data-testid="thread-search-bar">
          <Search size={13} className="muted" />
          <input
            ref={searchInputRef}
            value={props.searchQuery}
            onChange={e => props.onChangeSearchQuery(e.target.value)}
            placeholder={t("composer.searchPlaceholder")}
            data-testid="thread-search-input"
          />
          <button
            type="button"
            className="ghost icon-only"
            onClick={props.onCloseSearch}
            aria-label={t("acpModal.cancel")}
          >
            <X size={13} />
          </button>
        </div>
      )}

      <div
        className="stream-scroll"
        data-testid="turn-stream"
        ref={streamRef}
        onScroll={handleStreamScroll}
        onMouseUp={handleStreamMouseUp}
      >
        <div className="stream-inner">
          {visibleItems.length === 0 && props.loading ? null : visibleItems.length === 0 ? (
            <div className="welcome-hero" data-testid="welcome-card">
              <div className="welcome-hero-head">
                <span className="welcome-hero-mark">
                  <Atom size={20} />
                </span>
                <h1>{t("welcome.question")}</h1>
                <p className="welcome-hero-sub">{t("welcome.subtitle")}</p>
              </div>

              <div className="welcome-cta-row">
                <button
                  type="button"
                  className="primary"
                  onClick={() => {
                    props.onCreateThread();
                    textareaRef.current?.focus();
                  }}
                >
                  <MessageSquarePlus size={14} />
                  <span>{t("welcome.newResearch")}</span>
                </button>
                <button type="button" onClick={props.onOpenProject}>
                  <FolderOpen size={14} />
                  <span>{t("rail.openProject")}</span>
                </button>
                <button
                  type="button"
                  disabled={!props.connected}
                  onClick={props.onImportArchive}
                  data-testid="welcome-import-archive"
                >
                  <Upload size={14} />
                  <span>{t("transfer.welcomeImport")}</span>
                </button>
              </div>

              {props.recentProjects.length > 0 && (
                <div className="welcome-section" data-testid="recent-projects">
                  <div className="welcome-section-title">{t("welcome.recentProjects")}</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {props.recentProjects.slice(0, RECENT_LIMIT).map(r => {
                      const open = r.isOpen ? props.projects.find(p => p.projectId === r.projectId) : undefined;
                      const status = open
                        ? t("topbar.eventCount", { seq: open.sequence })
                        : r.available
                          ? t("recent.closed")
                          : t("recent.unavailable");
                      return (
                        <button
                          key={r.projectId}
                          type="button"
                          className={`list-item ${r.projectId === props.activeProjectId ? "active" : ""}`}
                          disabled={!r.available}
                          title={r.available ? r.root : t("recent.unavailableTitle", { root: r.root })}
                          onClick={() => props.onOpenRecent(r)}
                          data-testid={`recent-project-${r.projectId}`}
                          data-open={r.isOpen ? "true" : "false"}
                          data-available={r.available ? "true" : "false"}
                        >
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {r.sampleKind ? t(SAMPLE_NAMES[r.sampleKind]) : projectBaseName(r.root)}
                          </span>
                          <span className={`pill ${r.isOpen ? "mono" : r.available ? "" : "warn"}`}>{status}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="welcome-section">
                <div className="welcome-section-title">{t("welcome.exploreTitle")}</div>
                <div className="tutorial-grid">
                  <article
                    className="tutorial"
                    data-testid="tutorial-oscillator"
                    aria-busy={openingKind === "oscillator" || undefined}
                  >
                    <svg
                      className="accent-icon"
                      data-testid="oscillator-wave"
                      aria-hidden="true"
                      width="22"
                      height="22"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeLinecap="round"
                    >
                      <path d="M2 12H22" strokeDasharray="2 3" opacity=".5" />
                      <path
                        d="M2 12C3.67 4.67 5.33 4.67 7 12S10.33 19.33 12 12S15.33 4.67 17 12S20.33 19.33 22 12"
                        strokeWidth="1.9"
                      />
                    </svg>
                    <strong>{t(SAMPLE_NAMES.oscillator)}</strong>
                    <p>{t("welcome.sampleOscillatorDesc")}</p>
                    <button
                      disabled={oscillatorButton.disabled}
                      aria-disabled={oscillatorButton.opening || undefined}
                      title={oscillatorButton.title}
                      onClick={props.onOpenSampleProject}
                      data-testid="btn-open-sample-project"
                    >
                      {openingKind === "oscillator" ? (
                        <>
                          <Loader2 size={13} className="spin" aria-hidden="true" />
                          {t("welcome.sampleOpening")}
                        </>
                      ) : (
                        <>{t("welcome.openSampleBtn")} →</>
                      )}
                    </button>
                    {openingKind === "oscillator" && props.sampleOpening && (
                      <SampleOpenStatus locale={props.locale} opening={props.sampleOpening} />
                    )}
                  </article>
                  <article
                    className="tutorial"
                    data-testid="tutorial-gallery"
                    aria-busy={openingKind === "gallery" || undefined}
                  >
                    <span className="accent-icon" aria-hidden="true">
                      Σ
                    </span>
                    <strong>{t(SAMPLE_NAMES.gallery)}</strong>
                    <p>{t("welcome.galleryDesc")}</p>
                    <GalleryButton {...sampleButton("gallery")} />
                    {openingKind === "gallery" && props.sampleOpening && (
                      <SampleOpenStatus locale={props.locale} opening={props.sampleOpening} />
                    )}
                  </article>
                  <article
                    className="tutorial"
                    data-testid="tutorial-manuscript"
                    aria-busy={openingKind === "manuscript" || undefined}
                  >
                    <span className="accent-icon" aria-hidden="true">
                      ▤
                    </span>
                    <strong>{t(SAMPLE_NAMES.manuscript)}</strong>
                    <p>{t("welcome.paperDesc")}</p>
                    <GalleryButton kind="manuscript" {...sampleButton("manuscript")} />
                    {openingKind === "manuscript" && props.sampleOpening && (
                      <SampleOpenStatus locale={props.locale} opening={props.sampleOpening} />
                    )}
                  </article>
                </div>
                <div className="project-tools">
                  <button onClick={props.openImport}>＋ {t("common.importData")}</button>
                  <button
                    type="button"
                    className="ghost"
                    disabled={!props.connected || !props.activeProjectId}
                    onClick={props.onExportArchive}
                    data-testid="welcome-export-archive"
                  >
                    <Download size={13} />
                    <span>{t("transfer.welcomeExport")}</span>
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    disabled={props.busy || !props.connected}
                    onClick={props.onVerifyStore}
                  >
                    <ShieldCheck size={13} />
                    {t("topbar.verify")}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            visibleItems.map(item => {
              const displayTitle = resolveTitle(item);
              const displayBody = resolveBody(item);
              const displayMeta = resolveMeta(item);
              const isWorking = item.status === "thinking" || item.status === "streaming";
              const hintKey = TURN_ERROR_HINTS.get(item.errorCode);
              const attachedApprovals = placedApprovals.byCard.get(item.id) ?? [];
              const waitingForApproval = isWorking && attachedApprovals.some(a => a.pending);
              const elapsedSec =
                isWorking && item.startedAt
                  ? Math.max(0.5, (now - item.startedAt) / 1000).toFixed(1)
                  : item.elapsedMs !== undefined
                    ? (item.elapsedMs / 1000).toFixed(1)
                    : null;
              return (
                <article
                  key={item.id}
                  data-msg={item.id}
                  className={`turn-card ${item.kind} ${item.passed === false || item.status === "error" ? "check-fail" : ""} ${isWorking ? "working" : ""}`}
                  data-testid={
                    item.kind === "plan"
                      ? "proposed-plan-card"
                      : item.status === "thinking"
                        ? "turn-thinking-card"
                        : `stream-card-${item.kind}`
                  }
                >
                  <div className="turn-header">
                    <strong className="row">
                      {isWorking && <Loader2 size={13} className="spin accent-icon" />}
                      {item.kind === "plan" && <ClipboardList size={13} className="accent-icon" />}
                      <span>{displayTitle}</span>
                    </strong>
                    <div className="row">
                      {item.kind === "plan" && item.plan && (
                        <span
                          className={`pill ${
                            item.plan.status === "completed" || item.plan.status === "approved"
                              ? "ok"
                              : item.plan.status === "rejected" || item.plan.status === "aborted"
                                ? "err"
                                : item.plan.status === "executing"
                                  ? "accent"
                                  : "warn"
                          }`}
                          style={{ fontSize: 10.5 }}
                          data-testid={`plan-status-${item.plan.planId}`}
                        >
                          {item.plan.status === "approved"
                            ? t("plan.statusApproved")
                            : item.plan.status === "executing"
                              ? t("plan.statusExecuting")
                              : item.plan.status === "completed"
                                ? t("plan.statusCompleted")
                                : item.plan.status === "rejected"
                                  ? t("plan.statusRejected")
                                  : item.plan.status === "aborted"
                                    ? t("plan.statusAborted")
                                    : t("plan.statusPending")}
                        </span>
                      )}
                      {isWorking && (
                        <span
                          className={`pill ${waitingForApproval ? "warn" : "accent"} mono`}
                          data-testid={waitingForApproval ? "turn-waiting-approval" : undefined}
                        >
                          {waitingForApproval
                            ? t("center.waitingForApproval")
                            : item.status === "thinking"
                              ? t("center.thinking")
                              : t("center.streaming")}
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
                        <span className="muted mono" style={{ fontSize: 11.5 }}>
                          {t("center.workedFor", { sec: elapsedSec })}
                        </span>
                      )}
                      {item.passed !== undefined && (
                        <span className={`pill ${item.passed ? "ok" : "danger"}`}>
                          {item.passed ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
                          <span>{item.passed ? t("center.passed") : t("center.failed")}</span>
                        </span>
                      )}
                      {item.modelProvenance && !saidAlready.has(item.id) && (
                        <span
                          className={`pill ${item.modelProvenance.verified ? "ok" : "warn"}`}
                          title={item.modelProvenance.warning || modelStatus(item.modelProvenance)}
                          data-testid="model-provenance-badge"
                        >
                          {item.modelProvenance.verified ? "✓" : "⚠"}
                        </span>
                      )}
                      {displayMeta && <span className="muted mono">{displayMeta}</span>}
                    </div>
                  </div>
                  {item.modelProvenance && (
                    <details className="provenance-details" data-testid="model-provenance-details">
                      <summary>
                        {t("center.modelProvenanceDetails")}
                        {!saidAlready.has(item.id) && `: ${modelStatus(item.modelProvenance)}`}
                      </summary>
                      {saidAlready.has(item.id) && (
                        <div style={{ paddingTop: 3 }}>{modelStatus(item.modelProvenance)}</div>
                      )}
                      <div className="mono" style={{ paddingTop: 3 }}>
                        {t("center.provenanceRequested")}: {item.modelProvenance.requestedModel || t("picker.default")}{" "}
                        · {t("center.provenanceResolved")}: {item.modelProvenance.resolvedModel || "—"}
                        {item.modelProvenance.warning ? ` · ${item.modelProvenance.warning}` : ""}
                      </div>
                    </details>
                  )}
                  {item.tex && <MathBlock display tex={item.tex} />}
                  {item.kind === "plan" && item.plan ? (
                    <div className="proposed-plan-body" data-testid={`plan-card-${item.plan.planId}`}>
                      {item.plan.taskPrompt && (
                        <div
                          className="muted"
                          style={{ fontSize: 11.5, marginBottom: 6 }}
                          data-testid={`plan-task-${item.plan.planId}`}
                        >
                          <strong>{t("plan.originalTask")}:</strong> {item.plan.taskPrompt}
                        </div>
                      )}
                      <div className="row" style={{ gap: 6, marginBottom: 6, flexWrap: "wrap" }}>
                        <span
                          className="pill mono"
                          style={{ fontSize: 10.5 }}
                          data-testid={`plan-rev-${item.plan.planId}`}
                        >
                          {t("plan.revision", { rev: item.plan.revision ?? 1 })}
                        </span>
                        {(item.plan.approvalScope?.approvedBy || item.plan.decidedBy) && item.plan.decidedAt && (
                          <span
                            className="muted mono"
                            style={{ fontSize: 10.5 }}
                            data-testid={`plan-decided-meta-${item.plan.planId}`}
                          >
                            {t("plan.decidedMeta", {
                              actor: item.plan.approvalScope?.approvedBy || item.plan.decidedBy || "",
                              time: new Date(item.plan.decidedAt).toLocaleTimeString([], {
                                hour: "2-digit",
                                minute: "2-digit",
                              }),
                            })}
                          </span>
                        )}
                      </div>

                      {editingPlanId === item.plan.planId ? (
                        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 8 }}>
                          <textarea
                            rows={4}
                            value={editingPlanText}
                            onChange={e => setEditingPlanText(e.target.value)}
                            placeholder={t("plan.revisePlaceholder")}
                            data-testid={`plan-revise-input-${item.plan.planId}`}
                            style={{ width: "100%", fontSize: 12, fontFamily: "inherit" }}
                          />
                          <div className="row" style={{ gap: 6 }}>
                            <button
                              type="button"
                              className="primary"
                              onClick={() => {
                                const lines = editingPlanText
                                  .split(/\r?\n/)
                                  .map(l => l.trim())
                                  .filter(Boolean);
                                if (lines.length === 0) return;
                                props.onRevisePlan(
                                  item.plan!.planId,
                                  lines.map((description, idx) => ({ id: `step-${idx + 1}`, description })),
                                );
                                setEditingPlanId(null);
                                setEditingPlanText("");
                              }}
                              data-testid={`plan-revise-save-${item.plan.planId}`}
                            >
                              <span>{t("plan.saveRevision")}</span>
                            </button>
                            <button
                              type="button"
                              className="ghost"
                              onClick={() => {
                                setEditingPlanId(null);
                                setEditingPlanText("");
                              }}
                              data-testid={`plan-revise-cancel-${item.plan.planId}`}
                            >
                              <span>{t("plan.cancelRevision")}</span>
                            </button>
                          </div>
                        </div>
                      ) : (
                        <ol className="proposed-plan-steps">
                          {item.plan.steps.map(st => (
                            <li key={st.id}>{st.description}</li>
                          ))}
                        </ol>
                      )}

                      {item.plan.revisions &&
                        item.plan.revisions.length > 1 &&
                        (() => {
                          const prevRev = item.plan!.revisions![item.plan!.revisions!.length - 2];
                          const currSteps = item.plan!.steps.map(s => s.description);
                          const prevSteps = prevRev.steps.map(s => s.description);
                          const prevSet = new Set(prevSteps);
                          const currSet = new Set(currSteps);
                          return (
                            <details
                              style={{ marginBottom: 8, fontSize: 11.5 }}
                              data-testid={`plan-revision-diff-${item.plan!.planId}`}
                            >
                              <summary className="muted" style={{ cursor: "pointer" }}>
                                {t("plan.compareRevision", { rev: prevRev.revision })}
                              </summary>
                              <div
                                className="mono"
                                style={{
                                  marginTop: 4,
                                  padding: "6px 8px",
                                  borderRadius: 6,
                                  background: "var(--bg-elevated)",
                                  display: "flex",
                                  flexDirection: "column",
                                  gap: 2,
                                  fontSize: 11,
                                }}
                              >
                                <div className="muted" style={{ marginBottom: 2 }}>
                                  {t("plan.previousRevision", { rev: prevRev.revision })}
                                </div>
                                {prevSteps
                                  .filter(s => !currSet.has(s))
                                  .map((s, i) => (
                                    <div key={`rm-${i}`} style={{ color: "var(--danger)" }}>
                                      - {s}
                                    </div>
                                  ))}
                                {currSteps
                                  .filter(s => !prevSet.has(s))
                                  .map((s, i) => (
                                    <div key={`add-${i}`} style={{ color: "var(--ok, #3fb950)" }}>
                                      + {s}
                                    </div>
                                  ))}
                                {currSteps
                                  .filter(s => prevSet.has(s))
                                  .map((s, i) => (
                                    <div key={`eq-${i}`} className="muted">
                                      = {s}
                                    </div>
                                  ))}
                              </div>
                            </details>
                          );
                        })()}

                      {displayBody && (
                        <details
                          style={{ marginBottom: 8, fontSize: 11.5 }}
                          data-testid={`plan-raw-response-${item.plan.planId}`}
                        >
                          <summary className="muted" style={{ cursor: "pointer" }}>
                            {t("plan.rawAgentResponse")}
                          </summary>
                          <div style={{ marginTop: 6 }}>
                            <RichMessageBody t={t} text={displayBody} onOpenEvidence={props.onOpenEvidence} />
                          </div>
                        </details>
                      )}

                      {["pending", "approved"].includes(item.plan.status) && editingPlanId !== item.plan.planId && (
                        <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
                          <button
                            type="button"
                            className="ok"
                            onClick={() => props.onApprovePlan(item.plan!.planId)}
                            data-testid={`plan-approve-${item.plan.planId}`}
                          >
                            <CheckCircle2 size={12} />
                            <span>{t(item.plan.status === "approved" ? "plan.run" : "plan.approveAndExecute")}</span>
                          </button>
                          <button
                            type="button"
                            className="ghost"
                            onClick={() => {
                              setEditingPlanId(item.plan!.planId);
                              setEditingPlanText(item.plan!.steps.map(s => s.description).join("\n"));
                            }}
                            data-testid={`plan-revise-${item.plan.planId}`}
                          >
                            <span>{t("plan.suggestChanges")}</span>
                          </button>
                          <button
                            type="button"
                            className="danger"
                            onClick={() => props.onRejectPlan(item.plan!.planId)}
                            data-testid={`plan-reject-${item.plan.planId}`}
                          >
                            <XCircle size={12} />
                            <span>{t("plan.reject")}</span>
                          </button>
                        </div>
                      )}
                    </div>
                  ) : item.status === "thinking" && !displayBody ? (
                    waitingForApproval ? null : (
                      <div className="muted" style={{ fontStyle: "italic" }}>
                        {t("center.waitingForResponse")}
                      </div>
                    )
                  ) : item.kind === "user" ? (
                    <div style={{ whiteSpace: "pre-wrap" }}>{displayBody}</div>
                  ) : (
                    <>
                      {item.missingChars ? (
                        <div className="muted" data-testid="turn-text-missing">
                          {t(isWorking ? "center.textMissingNow" : "center.textMissing", { count: item.missingChars })}
                        </div>
                      ) : null}
                      {displayBody && (
                        <div>
                          <RichMessageBody t={t} text={displayBody} onOpenEvidence={props.onOpenEvidence} />
                          {item.status === "streaming" && <span className="stream-cursor">▍</span>}
                        </div>
                      )}
                      {!isWorking && (item.status === "error" || Boolean(item.errorMessage)) && (
                        <div className="turn-error-box" data-testid="turn-error-box">
                          <div className="row" style={{ gap: 6, alignItems: "flex-start" }}>
                            <AlertTriangle size={14} style={{ color: "var(--danger)", flexShrink: 0, marginTop: 2 }} />
                            <div className="turn-error-message">
                              {item.errorMessage || t("center.turnErrorFallback")}
                            </div>
                          </div>
                          {hintKey && <div className="turn-error-hint">{t(hintKey)}</div>}
                          <div className="turn-error-actions">
                            {item.retryContext && (
                              <button
                                type="button"
                                className="primary"
                                disabled={props.sendingTurn || !props.connected}
                                onClick={() => props.onRetryTurn(item.retryContext!)}
                                data-testid="turn-retry-btn"
                              >
                                <RotateCcw size={12} />
                                <span>{t("center.retryTurn")}</span>
                              </button>
                            )}
                            <button type="button" onClick={props.onSwitchModel} data-testid="turn-switch-model-btn">
                              <Sparkles size={12} />
                              <span>{t("center.switchModel")}</span>
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                  {item.attemptRefs && item.attemptRefs.length > 0 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      {item.id === "oscillator-sample-card" && (
                        <div className="muted" style={{ fontSize: 11 }}>
                          {t("center.historicalNote")}
                        </div>
                      )}
                      <div className="row">
                        {item.attemptRefs.map(ref => {
                          const liveAttempt = props.attempts.find(a => a.id === ref);
                          const revNorm = (liveAttempt?.review ?? "").toLowerCase();
                          const liveTag = liveAttempt?.published
                            ? t("inspector.published")
                            : revNorm === "accepted"
                              ? t("inspector.statusAccepted")
                              : revNorm === "rejected"
                                ? t("inspector.statusRejected")
                                : liveAttempt
                                  ? t("inspector.statusPending")
                                  : "";
                          return (
                            <button
                              key={ref}
                              type="button"
                              className={`pill ${liveAttempt?.published ? "ok" : "accent"}`}
                              onClick={() => props.onOpenEvidence(ref)}
                              title={`<run:${ref}/>`}
                              data-testid={`pill-run-${ref}`}
                            >
                              <span>{t("ref.run", { id: ref })}</span>
                              {liveTag && <span className="muted">· {liveTag}</span>}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {attachedApprovals.length > 0 && renderApprovals(attachedApprovals)}
                </article>
              );
            })
          )}
          {placedApprovals.unplaced.length > 0 && (
            <div className="turn-card approvals-unplaced" data-testid="approvals-unplaced">
              {renderApprovals(placedApprovals.unplaced)}
            </div>
          )}
          {visibleWaiting.map(item => (
            <QueuedMessage
              key={item.turnId}
              locale={props.locale}
              item={item}
              agentName={props.harnesses.find(h => h.id === item.profileId)?.name ?? item.profileId}
              connected={props.connected}
              onRemove={() => props.onUnqueueTurn(item)}
            />
          ))}
          {unreadCount > 0 && (
            <button
              type="button"
              className="primary new-events-pill"
              data-testid="new-events-indicator"
              onClick={() => {
                stickToBottomRef.current = true;
                setUnreadCount(0);
                if (streamRef.current) {
                  streamRef.current.scrollTop = streamRef.current.scrollHeight;
                }
              }}
            >
              <span>{t("center.newEvents", { count: unreadCount })}</span>
            </button>
          )}
        </div>
      </div>

      {selectionPopup && (
        <div
          className="selection-toolbar"
          style={{ top: selectionPopup.top, left: selectionPopup.left }}
          data-testid="selection-mini-toolbar"
        >
          <button
            type="button"
            className="ghost"
            onClick={() => {
              props.onChangePrompt(`${props.prompt ? props.prompt + "\n" : ""}> ${selectionPopup.text}\n`);
              setSelectionPopup(null);
              textareaRef.current?.focus();
            }}
          >
            <Quote size={11} />
            <span>{t("composer.selectionQuote")}</span>
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => {
              props.onChangePrompt(
                `${props.prompt ? props.prompt + "\n" : ""}${t("composer.selectionAsk")}: "${selectionPopup.text}"`,
              );
              setSelectionPopup(null);
              textareaRef.current?.focus();
            }}
          >
            <span>{t("composer.selectionAsk")}</span>
          </button>
        </div>
      )}

      {props.worktreeId && (
        <div className="science-toolbar">
          <strong title={props.worktreeId}>
            {t("branches.active")} · {props.worktreeId.slice(0, 8)}
          </strong>
          <button onClick={props.exitWorktree}>{t("branches.primary")}</button>
        </div>
      )}
      <ComposerIsland
        openSkills={props.activeProjectId ? props.openSkills : undefined}
        openImport={props.openImport}
        locale={props.locale}
        textareaRef={textareaRef}
        harnesses={props.harnesses}
        probeMap={props.probeMap}
        modelsByProfile={props.modelsByProfile}
        loadingProfileId={props.loadingProfileId}
        selectedHarness={props.selectedHarness}
        reviewerHarness={props.reviewerHarness}
        modelPin={props.modelPin}
        reasoning={props.reasoning}
        speed={props.speed}
        mode={props.mode}
        permissionMode={props.permissionMode}
        maxPermissionCeiling={props.maxPermissionCeiling}
        planGatePolicyEnabled={props.planGatePolicyEnabled}
        agreePlanFirst={props.agreePlanFirst}
        onToggleAgreePlanFirst={props.onToggleAgreePlanFirst}
        prompt={props.prompt}
        draftStash={props.draftStash}
        promptHistory={props.promptHistory}
        attempts={props.attempts}
        bindingId={props.bindingId}
        workspaceFiles={props.workspaceFiles}
        sendingTurn={props.sendingTurn}
        followUp={props.followUp}
        busy={props.busy}
        sampleOpening={Boolean(props.sampleOpening)}
        connected={props.connected}
        openModelPickerSeq={props.openModelPickerSeq}
        onSwitchModel={props.onSwitchModel}
        onLoadModels={props.onLoadModels}
        onSelectModel={props.onSelectModel}
        onSelectReviewerHarness={props.onSelectReviewerHarness}
        onChangeReasoning={props.onChangeReasoning}
        onChangeSpeed={props.onChangeSpeed}
        onChangeMode={props.onChangeMode}
        onChangePermissionMode={props.onChangePermissionMode}
        onChangePrompt={props.onChangePrompt}
        onStashDraft={props.onStashDraft}
        onRestoreDraft={props.onRestoreDraft}
        onSendTurn={props.onSendTurn}
        onQueueTurn={props.onQueueTurn}
        onSteerTurn={props.onSteerTurn}
        onCancelTurn={props.onCancelTurn}
        onQuickOscillator={props.onQuickOscillator}
        onQuickChecks={props.onQuickChecks}
        onQuickCrossReview={props.onQuickCrossReview}
        onVerifyStore={props.onVerifyStore}
      />
    </main>
  );
}
