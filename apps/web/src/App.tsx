import { DeskProvider, Desk } from "./components/ScientificWorkspace.tsx";
import { artifact } from "./components/DataTableViewer/Workbench.tsx";
import React from "react";
import {
  type ClientApprovalDecision,
  type ApprovalHistoryItem,
  type ClientOutboxEntry,
  type ComparisonReport,
  type Decision,
  type GraphSnapshot,
  type HarnessDiagnosticRecord,
  type HarnessModelsResult,
  type HarnessProfile,
  type HostConfig,
  type HostConfigPatch,
  type HostConfigProblem,
  type HostRecentProject,
  type HostRestoreReport,
  type InboxItem,
  type InboxState,
  type KeychainStatus,
  type PermissionMode,
  type ProposedPlan,
  type Receipt,
  type ResearchThread,
  type SampleKind,
  type ThreadTriageBucket,
  type WorkspaceDiffResult,
  type WorkspaceFileEntry,
  type WorkspaceGitStatus,
} from "../../../packages/contracts/src/browser.ts";
import type { EvidencePacketPreview, HostProjectsListResult } from "../../../packages/contracts/src/rpc.ts";
import { resolveBootstrap, type BootstrapConfig } from "./bootstrap.ts";
import { translate, type Locale } from "./i18n/index.ts";
import {
  clearOutboxEntry,
  getOutboxStorage,
  listOutboxEntries,
  saveOutboxEntry,
  subscribeOutboxStorage,
} from "./store/outbox.ts";
import { useAppStore } from "./store/useAppStore.ts";
import { ClientRpcError, WsTransportClient, type ConnectionState } from "./transport/client.ts";
import { BottomDrawer, type DrawerTab } from "./components/BottomDrawer.tsx";
import { stripAnsi, type TerminalChunk } from "./components/TerminalPane.tsx";
import { CenterStage, type WorkbenchItem } from "./components/CenterStage.tsx";
import type { ComposerMode } from "./components/ComposerIsland.tsx";
import type { ReasoningEffort, SpeedMode } from "./components/ModelPicker.tsx";
import { CommandPalette, type PaletteAction } from "./components/CommandPalette.tsx";
import { CustomAcpModal } from "./components/CustomAcpModal.tsx";
import { LeftRail, type ProjectSummaryItem } from "./components/LeftRail.tsx";
import { formatProjectDisplayName } from "./lib/projectDisplay.ts";
import {
  answerCardId,
  ThreadSessionRegistry,
  makeSessionKey,
  makeThreadKey,
  type ActiveTurnRecord,
} from "./lib/sessionRegistry.ts";
import { RightInspector, type InspectorTab, type ReviewConflictBanner } from "./components/RightInspector.tsx";
import { DecisionHoldLayer } from "./components/DecisionConfirm.tsx";
import { SampleProgressAnnounce } from "./components/SampleOpenStatus.tsx";
import type { GraphDepth } from "./components/ProvenanceGraph.tsx";
import { ReviewDispatchModal } from "./components/ReviewDispatchModal.tsx";
import { SettingsView, type HarnessProbeSummary } from "./components/SettingsView.tsx";
import { TopBar } from "./components/TopBar.tsx";
import { LayerStackProvider, LAYER_PRIORITY, useLayer } from "./hooks/useLayerStack.ts";
import { useApprovalInbox } from "./hooks/useApprovalInbox.ts";
import { useDraftPersistence } from "./hooks/useDraftPersistence.ts";
import { useResizablePanels } from "./hooks/useResizablePanels.ts";
import { matchShortcut } from "./lib/shortcuts.ts";
import { startError } from "./lib/startError.ts";
import { unitsCardText } from "./lib/unitsCard.ts";
import { threadApprovals } from "./lib/approvals.ts";
import type { ApprovalClick, ApprovalTarget } from "./lib/approvalNotice.ts";
import {
  composerCeiling,
  composerMode,
  UNKNOWN_PERMISSION,
  withChoice,
  withoutHost,
  withSettings,
  type ComposerPermission,
} from "./lib/composerPermission.ts";
import { AnswerOrder, HostStateOrder } from "./lib/hostState.ts";
import { savedChange, wholeAnswer, withLostAnswer, withRunningCard, withRunningItems } from "./lib/runningTurn.ts";
import {
  ScientificSelectionManager,
  captureScienceViews,
  restoreScienceViews,
  type ScientificSelection,
} from "./lib/scientificSelection.ts";
import { deriveScientificStatuses } from "./lib/scientificStatus.ts";
import { newProgressId, parseSampleProgress, type SampleOpening } from "./lib/sampleProgress.ts";
import {
  buildDecisionEntry,
  DecisionHold,
  isLegacyReasonlessReject,
  SerialReviewSender,
  type HeldDecision,
} from "./lib/reviewDecision.ts";

const TERMINAL_CONFLICT_CODES = new Set([
  "REVIEW_CONFLICT",
  "CANDIDATE_INELIGIBLE",
  "REQUEST_ID_REUSED",
  "INVALID_REQUEST",
  "PROJECT_MISMATCH",
]);

const isTooNew = (err: unknown) => err instanceof ClientRpcError && err.failure.code === "PROJECT_TOO_NEW";
/** The link for which the host refused a project, or null if that was not the reason. */
const linkIn = (failure: { code: string; details?: unknown }): string | null =>
  failure.code === "PROJECT_HAS_LINK" ? String((failure.details as { link?: unknown } | undefined)?.link ?? "") : null;
const linkOf = (err: unknown) => (err instanceof ClientRpcError ? linkIn(err.failure) : null);

function readSaved<T extends string>(key: string, fallback: T): T {
  try {
    const v = window.localStorage.getItem(key);
    return (v as T) || fallback;
  } catch {
    return fallback;
  }
}

type ThreadModelPref = {
  harnessId: string;
  modelPin: string;
  reasoning: ReasoningEffort;
  speed: SpeedMode;
};

const THREAD_MODEL_PREFS_KEY = "adept.threadModelPrefs.v1";
/** The restore report (`restore.at`) whose notice the user dismissed (FUN-03). */
const RESTORE_NOTICE_DISMISSED_KEY = "adept.restoreNoticeDismissedAt";

function formatRootName(root: string): string {
  const parts = root.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? root;
}

function loadThreadModelPrefs(): Record<string, ThreadModelPref> {
  try {
    const raw = localStorage.getItem(THREAD_MODEL_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveThreadModelPref(key: string, pref: ThreadModelPref) {
  try {
    const all = loadThreadModelPrefs();
    all[key] = pref;
    all.__last__ = pref;
    localStorage.setItem(THREAD_MODEL_PREFS_KEY, JSON.stringify(all));
  } catch {}
}

function formatReceiptNotice(locale: Locale, r: Receipt): string {
  const decNorm = (r.decision ?? "").toLowerCase();
  const localizedDecision = (
    decNorm === "accepted"
      ? translate(locale, "inspector.statusAccepted")
      : decNorm === "rejected"
        ? translate(locale, "inspector.statusRejected")
        : r.decision
  ).toLowerCase();
  return translate(locale, "inspector.receiptLine", {
    candidate: r.candidate,
    decision: localizedDecision,
    actor: r.actor ?? "unknown",
    seq: r.seq,
  });
}

export function App() {
  return (
    <LayerStackProvider>
      <AppInner />
    </LayerStackProvider>
  );
}

function AppInner() {
  const [locale, setLocaleState] = React.useState<Locale>(() => readSaved("adept.locale", "en"));
  const [agentLang, setAgentLangState] = React.useState<Locale>(() => readSaved("adept.agentLang", "en"));
  const [manuscriptLang, setManuscriptLangState] = React.useState<Locale>(() =>
    readSaved("adept.manuscriptLang", "en"),
  );
  const [theme, setThemeState] = React.useState<"dark" | "light">(() => readSaved("adept.theme", "dark"));

  const [connection, setConnection] = React.useState<ConnectionState>("connecting");
  const [connectionError, setConnectionError] = React.useState("");
  // Read on every render and subscribed before any effect runs, so a fallback is never missed.
  const outboxStorage = React.useSyncExternalStore(subscribeOutboxStorage, getOutboxStorage);
  const [alertBanner, setAlertBanner] = React.useState<{ projectId: string | null; text: string } | null>(null);
  const [noticeBanner, setNoticeBanner] = React.useState<{
    projectId: string | null;
    text: string;
    /** UX-01 (#80): one optional button, e.g. to open a sample that became ready in the background. */
    action?: { label: string; testId: string; run: () => void };
  } | null>(null);
  const [busy, setBusy] = React.useState(false);
  // UX-01 (#80): the tutorial sample being opened. Separate from `busy`, so it blocks only the tutorial Open buttons.
  const [sampleOpening, setSampleOpening] = React.useState<SampleOpening | null>(null);
  const sampleOpeningRef = React.useRef(false);
  const [openModelPickerSeq, setOpenModelPickerSeq] = React.useState(0);

  const setAlert = React.useCallback((text: string, pid?: string | null) => {
    if (!text) {
      setAlertBanner(null);
    } else {
      setAlertBanner({ projectId: pid === undefined ? activeProjectRef.current : pid, text });
    }
  }, []);

  const setNotice = React.useCallback((text: string, pid?: string | null) => {
    if (!text) {
      setNoticeBanner(null);
    } else {
      setNoticeBanner({ projectId: pid === undefined ? activeProjectRef.current : pid, text });
    }
  }, []);

  const [projects, setProjects] = React.useState<ProjectSummaryItem[]>([]);
  // FUN-03: host recents, the startup restore report and registry problems, from host.projects.list.
  const [recentProjects, setRecentProjects] = React.useState<HostRecentProject[]>([]);
  const [restoreReport, setRestoreReport] = React.useState<HostRestoreReport | null>(null);
  const [registryError, setRegistryError] = React.useState<string | null>(null);
  const [dismissedRestoreAt, setDismissedRestoreAt] = React.useState<string | null>(() => {
    try {
      return window.localStorage.getItem(RESTORE_NOTICE_DISMISSED_KEY);
    } catch {
      return null;
    }
  });
  const [answers] = React.useState(() => new AnswerOrder());
  const loadProjectList = React.useCallback(
    async (client: WsTransportClient): Promise<HostProjectsListResult> => {
      const asked = answers.ask();
      const list = await client.request("host.projects.list");
      if (!answers.takes("projects", asked)) return list;
      setProjects(list.projects ?? []);
      setRecentProjects(list.recent ?? []);
      setRestoreReport(list.restore ?? null);
      setRegistryError(list.registryError ?? null);
      return list;
    },
    [answers],
  );
  const [activeProjectId, setActiveProjectId] = React.useState<string | null>(null);
  const [summary, setSummary] = React.useState<any>(null);
  const [graph, setGraph] = React.useState<GraphSnapshot | null>(null);
  const [comparison, setComparison] = React.useState<ComparisonReport | null>(null);
  const [evidence, setEvidence] = React.useState<any>(null);
  const [notebook, setNotebook] = React.useState<any[]>([]);
  const {
    inbox,
    setInbox,
    inboxLost,
    waiting: pendingApprovalCount,
    revealApproval,
    noticeSwitch,
  } = useApprovalInbox({
    locale,
    projects,
    open: target => void openApproval(target),
    decide: click => void decideFromNotice(click),
  });
  // UX-02: approvals of the active thread from the journal, and the approvals being decided (`projectId::approvalId`).
  const [approvalHistory, setApprovalHistory] = React.useState<{
    projectId: string;
    threadId: string;
    items: ApprovalHistoryItem[];
  } | null>(null);
  const approvalBusyRef = React.useRef(new Set<string>());
  const [approvalBusy, setApprovalBusy] = React.useState<ReadonlySet<string>>(() => new Set());
  const [outbox, setOutbox] = React.useState<ClientOutboxEntry[]>([]);

  const [harnesses, setHarnesses] = React.useState<HarnessProfile[]>([]);
  const [probeMap, setProbeMap] = React.useState<Record<string, HarnessProbeSummary>>({});
  const [modelsByProfile, setModelsByProfile] = React.useState<Record<string, HarnessModelsResult>>({});
  const [diagnosticsByProfile, setDiagnosticsByProfile] = React.useState<
    Record<string, HarnessDiagnosticRecord | null>
  >({});
  const [hostOrder] = React.useState(() => new HostStateOrder());
  const [hostConfig, setHostConfig] = React.useState<HostConfig | null>(null);
  const hostConfigRef = React.useRef<HostConfig | null>(null);
  const [hostConfigProblem, setHostConfigProblem] = React.useState<HostConfigProblem | null>(null);
  const [agreePlanFirst, setAgreePlanFirst] = React.useState(false);
  const [keychainStatus, setKeychainStatus] = React.useState<KeychainStatus | null>(null);
  const [loadingProfileId, setLoadingProfileId] = React.useState<string | null>(null);
  const [runningDiagnosticId, setRunningDiagnosticId] = React.useState<string | null>(null);
  const [conformanceErrorByProfile, setConformanceErrorByProfile] = React.useState<Record<string, string>>({});
  const [selectedHarness, setSelectedHarness] = React.useState(() => {
    const last = loadThreadModelPrefs().__last__;
    return last?.harnessId || "codex";
  });
  const [reviewerHarness, setReviewerHarness] = React.useState<string>("kimi");
  const [reviewerModelPin, setReviewerModelPin] = React.useState<string>("");
  const [editingAcpProfile, setEditingAcpProfile] = React.useState<HarnessProfile | null>(null);
  const [modelPin, setModelPin] = React.useState(() => {
    const last = loadThreadModelPrefs().__last__;
    return last?.modelPin || "";
  });
  const [reviewModalOpen, setReviewModalOpen] = React.useState(false);
  const [reviewPreview, setReviewPreview] = React.useState<EvidencePacketPreview | null>(null);
  const [loadingReviewPreview, setLoadingReviewPreview] = React.useState(false);
  const [reviewConflict, setReviewConflict] = React.useState<ReviewConflictBanner | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = React.useState<string | null>(null);
  const [selectedAttemptId, setSelectedAttemptId] = React.useState<string | null>(null);
  const [compareLeftId, setCompareLeftId] = React.useState<string>("");
  const [compareRightId, setCompareRightId] = React.useState<string>("");
  const [compareMode, setCompareMode] = React.useState<"overlay" | "side-by-side">("overlay");
  const [leftEvidence, setLeftEvidence] = React.useState<any>(null);
  const [rightEvidence, setRightEvidence] = React.useState<any>(null);
  const [graphView, setGraphView] = React.useState<ScientificSelection["graphView"]>();
  const [graphDepth, setGraphDepth] = React.useState<GraphDepth>(2);
  const [graphFullscreen, setGraphFullscreen] = React.useState(false);
  const [graphFocusedNodeId, setGraphFocusedNodeId] = React.useState<string | null>(null);
  const [navVersion, setNavVersion] = React.useState(0);
  const [paperTask, setPaperTask] = React.useState<InboxItem | null>(null);
  const [deskRestore, setDeskRestore] = React.useState<{ target: ScientificSelection; keepThread?: boolean } | null>(
    null,
  );
  const [scienceEpoch, setScienceEpoch] = React.useState(0);
  const selectionRef = React.useRef<ScientificSelectionManager>(new ScientificSelectionManager());
  const inspectorScrollRef = React.useRef<HTMLDivElement | null>(null);
  const compareReqSeqRef = React.useRef(0);
  const restoringThreadPrefRef = React.useRef(false);
  const [reasoning, setReasoning] = React.useState<ReasoningEffort>(() => {
    const last = loadThreadModelPrefs().__last__;
    return last?.reasoning || readSaved("adept.reasoning", "medium");
  });
  const [speed, setSpeed] = React.useState<SpeedMode>(() => {
    const last = loadThreadModelPrefs().__last__;
    return last?.speed || readSaved("adept.speed", "standard");
  });
  const [mode, setMode] = React.useState<ComposerMode>("research");
  const [composerPermission, setComposerPermission] = React.useState<ComposerPermission>(UNKNOWN_PERMISSION);
  const permissionMode = composerMode(composerPermission);
  const [prompt, setPrompt] = React.useState("");
  const [activeTurnsByThread, setActiveTurnsByThread] = React.useState<Record<string, ActiveTurnRecord>>({});
  const [streamItems, setStreamItems] = React.useState<WorkbenchItem[]>([]);

  const leftRailOpen = useAppStore(s => s.leftRailOpen);
  const rightRailOpen = useAppStore(s => s.rightRailOpen);
  const viewMode = useAppStore(s => s.viewMode);
  const settingsTab = useAppStore(s => s.settingsTab);
  const setLeftRailOpen = useAppStore(s => s.setLeftRailOpen);
  const setRightRailOpen = useAppStore(s => s.setRightRailOpen);
  const setViewMode = useAppStore(s => s.setViewMode);
  const setSettingsTab = useAppStore(s => s.setSettingsTab);
  const drawerOpen = useAppStore(s => s.drawerOpen);
  const setDrawerOpen = useAppStore(s => s.setDrawerOpen);
  const drawerTab = useAppStore(s => s.drawerTab);
  const setDrawerTab = useAppStore(s => s.setDrawerTab);
  const inspectorTab = useAppStore(s => s.inspectorTab);
  const setInspectorTab = useAppStore(s => s.setInspectorTab);
  const paletteOpen = useAppStore(s => s.paletteOpen);
  const setPaletteOpen = useAppStore(s => s.setPaletteOpen);
  const customAcpModalOpen = useAppStore(s => s.customAcpModalOpen);
  const setCustomAcpModalOpen = useAppStore(s => s.setCustomAcpModalOpen);
  const threadSearchOpen = useAppStore(s => s.threadSearchOpen);
  const setThreadSearchOpen = useAppStore(s => s.setThreadSearchOpen);
  const threadSearchQuery = useAppStore(s => s.threadSearchQuery);
  const setThreadSearchQuery = useAppStore(s => s.setThreadSearchQuery);
  const byProject = useAppStore(s => s.byProject);

  const [filter, setFilter] = React.useState("");
  const [reasons, setReasons] = React.useState<Record<string, string>>({});
  // FUN-02 (#79): a confirmed decision waits here for 10 s (Undo / Send now) before it reaches the outbox.
  const [heldDecision, setHeldDecision] = React.useState<HeldDecision | null>(null);
  // Sends one review at a time; a decision that becomes ready while another is in flight is queued, not dropped.
  const sendReviewRef = React.useRef<(entry: ClientOutboxEntry, isRetry: boolean) => Promise<void>>(async () => {});
  const reviewSenderRef = React.useRef<SerialReviewSender | null>(null);
  reviewSenderRef.current ??= new SerialReviewSender((entry, isRetry) => sendReviewRef.current(entry, isRetry));
  const decisionHoldRef = React.useRef<DecisionHold | null>(null);
  // Where focus goes back to when the hold ends (the data-testid of the button that opened the confirm step).
  const [holdReturnFocus, setHoldReturnFocus] = React.useState<string | null>(null);
  decisionHoldRef.current ??= new DecisionHold(entry => {
    // Fail closed: a held decision only ever commits for the project that is still open.
    if (entry.projectId !== activeProjectRef.current) {
      setNoticeBanner({
        projectId: null,
        text: translate(localeRef.current, "decision.droppedNotActive", { candidate: entry.candidate }),
      });
      return;
    }
    void reviewSenderRef.current!.submit(entry, false);
  });
  React.useEffect(() => {
    const hold = decisionHoldRef.current!;
    const off = hold.subscribe(setHeldDecision);
    // Closing the window during the hold sends nothing: the held decision only ever lived in memory.
    return () => {
      off();
      hold.dispose();
    };
  }, []);
  const [workspaceFiles, setWorkspaceFiles] = React.useState<WorkspaceFileEntry[]>([]);
  const [selectedFile, setSelectedFile] = React.useState<{ path: string; content: string; digest: string } | null>(
    null,
  );
  const [gitStatus, setGitStatus] = React.useState<WorkspaceGitStatus | null>(null);
  const [diffResult, setDiffResult] = React.useState<WorkspaceDiffResult | null>(null);

  const [terminalId, setTerminalId] = React.useState<string | null>(null);
  const [terminalOutput, setTerminalOutput] = React.useState("");
  const [terminalChunks, setTerminalChunks] = React.useState<TerminalChunk[]>([]);
  const [streamOutput, setStreamOutput] = React.useState("");
  const [wireRecords, setWireRecords] = React.useState<any[]>([]);
  const [logState, setLogState] = React.useState<{ count: number; tail: string[]; job: any }>({
    count: 0,
    tail: [],
    job: null,
  });
  const undoTimerRef = React.useRef<number | null>(null);
  const activeSlice = activeProjectId ? byProject[activeProjectId] : undefined;
  const projectThreads = activeSlice?.threads ?? [];
  const activeThreadId = activeSlice?.activeThreadId ?? null;

  const [viewport, setViewport] = React.useState(() => ({
    w: typeof window !== "undefined" ? window.innerWidth : 1360,
    h: typeof window !== "undefined" ? window.innerHeight : 860,
  }));

  React.useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const isNarrow = viewport.w < 1000;
  const isMedium = viewport.w >= 1000 && viewport.w < 1280;
  const isShortViewport = viewport.h < 650;
  const leftIsOverlay = isNarrow || (isMedium && rightRailOpen);
  const rightIsOverlay = isNarrow;

  // On initial narrow load, avoid covering the canvas with both overlays at once.
  const prevNarrowRef = React.useRef(isNarrow);
  React.useEffect(() => {
    if (isNarrow && !prevNarrowRef.current) {
      setLeftRailOpen(false);
      setRightRailOpen(false);
    }
    prevNarrowRef.current = isNarrow;
  }, [isNarrow, setLeftRailOpen, setRightRailOpen]);

  const {
    sizes: panelSizes,
    dragging: resizingPanel,
    startDrag: startPanelDrag,
    nudge: nudgePanel,
    resetPanel,
    resetAllPanels,
  } = useResizablePanels(viewport.w, viewport.h, leftRailOpen && !leftIsOverlay, rightRailOpen && !rightIsOverlay);

  /** Unless newer settings are applied already. `connection`: the one they were asked for on, if a wait came after. */
  const applyHostConfig = React.useCallback(
    (cfg: HostConfig, connection?: number) => {
      if (!hostOrder.takesConfig(cfg, connection)) return;
      hostConfigRef.current = cfg;
      setHostConfig(cfg);
      if (cfg.reviewerHarness) setReviewerHarness(cfg.reviewerHarness);
      setReviewerModelPin(cfg.reviewerModelPin ?? "");
      setComposerPermission(prev => withSettings(prev, cfg));
    },
    [hostOrder],
  );

  useDraftPersistence(activeProjectId, activeThreadId, prompt, setPrompt);

  // Per-thread harness & model persistence across thread switches and restarts
  React.useEffect(() => {
    if (!activeProjectId || !activeThreadId) return;
    const key = makeThreadKey(activeProjectId, activeThreadId);
    const prefs = loadThreadModelPrefs();
    const saved = prefs[key];
    if (saved) {
      restoringThreadPrefRef.current = true;
      setSelectedHarness(saved.harnessId || "codex");
      setModelPin(saved.modelPin || "");
      if (saved.reasoning) setReasoning(saved.reasoning);
      if (saved.speed) setSpeed(saved.speed);
      queueMicrotask(() => {
        restoringThreadPrefRef.current = false;
      });
    }
  }, [activeProjectId, activeThreadId]);

  React.useEffect(() => {
    if (restoringThreadPrefRef.current) return;
    const key = activeProjectId && activeThreadId ? makeThreadKey(activeProjectId, activeThreadId) : "__last__";
    saveThreadModelPref(key, {
      harnessId: selectedHarness,
      modelPin,
      reasoning,
      speed,
    });
  }, [activeProjectId, activeThreadId, selectedHarness, modelPin, reasoning, speed]);

  useLayer({
    id: "overlay-left-rail",
    active: viewMode === "workspace" && leftRailOpen && leftIsOverlay,
    priority: LAYER_PRIORITY.OVERLAY_PANE,
    onEscape: () => setLeftRailOpen(false),
    restoreFocus: false,
  });

  useLayer({
    id: "overlay-right-rail",
    active: viewMode === "workspace" && rightRailOpen && rightIsOverlay,
    priority: LAYER_PRIORITY.OVERLAY_PANE,
    onEscape: () => setRightRailOpen(false),
    restoreFocus: false,
  });
  const draftStash = activeSlice?.draftStash ?? [];
  const promptHistory = activeSlice?.promptHistory ?? [];
  const undoArchived = activeSlice?.undoArchived ?? null;

  const clientRef = React.useRef<WsTransportClient | null>(null);
  const bootstrapRef = React.useRef<BootstrapConfig | null>(null);
  const activeProjectRef = React.useRef<string | null>(null);
  const seqByProjectRef = React.useRef<Map<string, number>>(new Map());
  const sendingReviewRef = React.useRef(false);
  const localeRef = React.useRef(locale);
  localeRef.current = locale;
  const sessionRegistryRef = React.useRef<ThreadSessionRegistry>(new ThreadSessionRegistry());
  const pendingTurnStartRef = React.useRef<number>(0);
  const harnessesRef = React.useRef<HarnessProfile[]>([]);
  const terminalIdRef = React.useRef<string | null>(null);
  const terminalSubIdRef = React.useRef<string | null>(null);
  const terminalStreamSubIdRef = React.useRef<string | null>(null);
  const lastTermSeqRef = React.useRef<{ gen: number; seq: number }>({ gen: 0, seq: 0 });
  harnessesRef.current = harnesses;
  const loadAgents = React.useCallback(
    async (client: WsTransportClient) => {
      const asked = answers.ask();
      const { profiles } = await client.request("harness.catalog.list");
      if (!answers.takes("agents", asked)) return;
      harnessesRef.current = profiles;
      setHarnesses(profiles);
    },
    [answers],
  );
  const loadKeychain = React.useCallback(
    async (client: WsTransportClient) => {
      const asked = answers.ask();
      const status = await client.request("keychain.status");
      if (answers.takes("keychain", asked)) setKeychainStatus(status);
    },
    [answers],
  );
  /** After the user has saved or deleted a key. */
  const showKeychain = React.useCallback(
    (status: KeychainStatus) => {
      answers.changed("keychain");
      setKeychainStatus(status);
    },
    [answers],
  );
  const loadDiagnostics = React.useCallback(
    async (client: WsTransportClient) => {
      const asked = answers.ask();
      const { diagnostics } = await client.request("harness.diagnostics.list");
      setDiagnosticsByProfile(prev =>
        Object.fromEntries(answers.merge("diagnostic", asked, Object.entries(prev), Object.entries(diagnostics))),
      );
    },
    [answers],
  );
  /** After a check of this agent has ended. */
  const showDiagnostic = React.useCallback(
    (profileId: string, diagnostic: HarnessDiagnosticRecord) => {
      answers.changed(`diagnostic/${profileId}`);
      setDiagnosticsByProfile(prev => ({ ...prev, [profileId]: diagnostic }));
    },
    [answers],
  );

  const t = React.useCallback(
    (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate(locale, k, v),
    [locale],
  );

  React.useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  React.useEffect(() => {
    document.documentElement.dataset.theme = theme;
    void window.adeptDesktop?.setTitleBarTheme?.(theme);
    try {
      window.localStorage.setItem("adept.theme", theme);
    } catch {}
  }, [theme]);

  const setLocale = React.useCallback((loc: Locale) => {
    setLocaleState(loc);
    clientRef.current?.setLocale(loc);
    try {
      window.localStorage.setItem("adept.locale", loc);
    } catch {}
  }, []);

  const setAgentLang = (loc: Locale) => {
    setAgentLangState(loc);
    try {
      window.localStorage.setItem("adept.agentLang", loc);
    } catch {}
  };

  const setManuscriptLang = (loc: Locale) => {
    setManuscriptLangState(loc);
    try {
      window.localStorage.setItem("adept.manuscriptLang", loc);
    } catch {}
  };

  const reconcileOutbox = React.useCallback(async (projectId: string) => {
    const client = clientRef.current;
    if (!client || sendingReviewRef.current) return;
    const saved = await listOutboxEntries(projectId);
    const remaining: ClientOutboxEntry[] = [];
    for (const item of saved) {
      try {
        const receipt = await client.request("journal.receipt", { requestId: item.requestId }, { projectId });
        if (receipt) {
          await clearOutboxEntry(projectId, item.requestId);
          setAlert("");
          setNotice(formatReceiptNotice(locale, receipt), projectId);
        } else {
          remaining.push(item);
        }
      } catch {
        remaining.push(item);
      }
    }
    setOutbox(remaining);
  }, []);

  const refreshProjectState = React.useCallback(async (projectId: string) => {
    const client = clientRef.current;
    if (!client) return;
    const [sum, gSnap] = await Promise.all([
      client.request("project.inspect", {}, { projectId }),
      client.request("graph.snapshot", {}, { projectId }),
      loadProjectList(client),
    ]);
    // The user may have switched project meanwhile: a late reply must not show this project's results in that one.
    if (activeProjectRef.current !== projectId) return;
    setSummary(sum);
    setGraph(gSnap);
    setLastSyncedAt(new Date().toISOString());
    seqByProjectRef.current.set(projectId, sum.sequence);

    const objs = (gSnap?.nodes ?? []).filter(n => n.kind === "objection" && n.data).map(n => n.data as any);
    const validIds = sum.attempts
      .filter(a => deriveScientificStatuses(a, objs, sum.bindingId).eligibleForQuantitativeComparison)
      .map(a => a.id);
    if (validIds.length >= 2) {
      setCompareLeftId(prev => (prev && validIds.includes(prev) ? prev : validIds[0]));
      setCompareRightId(prev =>
        prev && validIds.includes(prev) && prev !== validIds[0]
          ? prev
          : validIds.includes("R2")
            ? "R2"
            : validIds[validIds.length - 1],
      );
    } else {
      setComparison(null);
      setLeftEvidence(null);
      setRightEvidence(null);
    }
  }, []);

  const refreshWorkspace = React.useCallback(async (projectId?: string) => {
    const pid = projectId ?? activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    try {
      const [filesRes, gitRes, diffRes] = await Promise.all([
        client.request("workspace.files.list", {}, { projectId: pid }),
        client.request("workspace.git.status", {}, { projectId: pid }),
        client.request("workspace.diff.turn", {}, { projectId: pid }),
      ]);
      setWorkspaceFiles(filesRes.files);
      setGitStatus(gitRes);
      setDiffResult(diffRes);
    } catch {}
  }, []);

  const refreshInbox = React.useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    const { connection } = hostOrder;
    try {
      const now = await client.request("host.inbox.list");
      if (hostOrder.takesInbox(now, connection)) setInbox(now.items);
    } catch {}
  }, []);

  const refreshApprovals = React.useCallback(async (projectId: string) => {
    const client = clientRef.current;
    if (!client) return;
    const threadId = useAppStore.getState().getSlice(projectId).activeThreadId;
    if (!threadId) return;
    try {
      const res = await client.request("harness.approval.list", { threadId }, { projectId });
      if (activeProjectRef.current !== projectId) return;
      if (useAppStore.getState().getSlice(projectId).activeThreadId !== threadId) return;
      setApprovalHistory({ projectId, threadId, items: res?.approvals ?? [] });
    } catch {
      // Keep the last history: the chat still shows pending approvals from Needs You, the next refresh retries.
    }
  }, []);

  // One handler for Needs You, the chat card and the notifications, so all act on the same host approval and are busy
  // together. Resolves with the error, if the decision was refused or not sent.
  const decideApproval = React.useCallback(
    async (projectId: string, approvalId: string, decision: ClientApprovalDecision, reason?: string | null) => {
      const client = clientRef.current;
      const key = `${projectId}::${approvalId}`;
      if (approvalBusyRef.current.has(key)) return null;
      if (!client) return t("approval.notSent");
      approvalBusyRef.current.add(key);
      setApprovalBusy(new Set(approvalBusyRef.current));
      const failed = await client
        .request("harness.approval.decide", { approvalId, decision, ...(reason ? { reason } : {}) }, { projectId })
        .then(
          () => null,
          err => (err as Error).message,
        );
      if (failed) setAlert(failed, projectId);
      void Promise.all([refreshInbox(), refreshApprovals(projectId)]).finally(() => {
        approvalBusyRef.current.delete(key);
        setApprovalBusy(new Set(approvalBusyRef.current));
      });
      return failed;
    },
    [refreshApprovals, refreshInbox, setAlert, t],
  );

  React.useEffect(() => {
    if (activeProjectId && activeThreadId && connection === "connected") void refreshApprovals(activeProjectId);
  }, [activeProjectId, activeThreadId, connection, refreshApprovals]);

  const activeThreadApprovals = React.useMemo(() => {
    if (!activeProjectId || !activeThreadId) return [];
    const history =
      approvalHistory?.projectId === activeProjectId && approvalHistory.threadId === activeThreadId
        ? approvalHistory.items
        : [];
    return threadApprovals(history, inbox, activeProjectId, activeThreadId);
  }, [approvalHistory, inbox, activeProjectId, activeThreadId]);
  const activeApprovalBusy = React.useMemo(() => {
    const prefix = `${activeProjectId}::`;
    return new Set([...approvalBusy].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length)));
  }, [approvalBusy, activeProjectId]);

  /** Changes the messages of a chat, also on the screen if it is the active one. */
  const changeThreadItems = React.useCallback(
    (projectId: string, threadId: string, updater: (prev: WorkbenchItem[]) => WorkbenchItem[]): WorkbenchItem[] => {
      const next = useAppStore.getState().updateThreadItemsById(projectId, threadId, updater);
      const { activeThreadId: shown } = useAppStore.getState().getSlice(projectId);
      if (activeProjectRef.current === projectId && shown === threadId) setStreamItems(next);
      return next;
    },
    [],
  );
  const persistThreadItems = React.useCallback(
    (
      originProjectId: string,
      originThreadId: string | null,
      updater: (prev: WorkbenchItem[]) => WorkbenchItem[],
    ): WorkbenchItem[] => {
      const client = clientRef.current;
      const slice = useAppStore.getState().getSlice(originProjectId);
      const tid = originThreadId ?? slice.activeThreadId ?? slice.threads[0]?.threadId ?? null;
      if (!tid) {
        let next: WorkbenchItem[] = [];
        if (activeProjectRef.current === originProjectId) {
          setStreamItems(prev => {
            next = updater(prev);
            return next;
          });
        }
        return next;
      }
      let before: WorkbenchItem[] = [];
      const next = changeThreadItems(originProjectId, tid, prev => updater((before = prev)));
      const change = savedChange(before, next);
      if (client && change) {
        void client
          .request("thread.update", { threadId: tid, ...change }, { projectId: originProjectId })
          .catch(err => {
            setAlert(t("center.threadSaveFailed", { message: (err as Error).message }), originProjectId);
          });
      }
      return next;
    },
    [changeThreadItems, setAlert, t],
  );

  /** Changes the card of a plan in the active chat. */
  const updatePlanCard = (
    projectId: string,
    planId: string,
    change: (card: WorkbenchItem, plan: ProposedPlan) => WorkbenchItem,
  ) =>
    persistThreadItems(projectId, null, prev =>
      prev.map(it => (it.plan?.planId === planId ? change(it, it.plan) : it)),
    );

  /**
   * FUN-02: a project switch is starting. Drop a held decision that belongs to another project now, synchronously,
   * before anything is awaited, so its timer cannot fire mid-switch. `null` means the target is not known yet (a
   * project or sample is about to be opened), and any held decision is dropped.
   */
  const dropHeldDecisionForSwitch = React.useCallback((targetProjectId: string | null) => {
    const hold = decisionHoldRef.current;
    if (!hold?.current) return;
    const dropped = targetProjectId === null ? hold.undo() : hold.dropUnlessProject(targetProjectId);
    if (dropped) {
      // Not tied to a project, so it stays visible while the switch is still loading and after it.
      setNoticeBanner({
        projectId: null,
        text: translate(localeRef.current, "decision.droppedOnSwitch", { candidate: dropped.candidate }),
      });
    }
  }, []);

  const withCard = React.useCallback((items: WorkbenchItem[], turn: ActiveTurnRecord) => {
    const agent = harnessesRef.current.find(h => h.id === turn.profileId)?.name;
    return withRunningCard(items, turn, agent ?? turn.profileId);
  }, []);
  const threadsFromHost = React.useCallback(
    (projectId: string, threads: ResearchThread[]) => {
      const running = (threadId: string) => sessionRegistryRef.current.getActiveTurn(projectId, threadId);
      const shown = useAppStore.getState().getSlice(projectId).threads;
      return withRunningItems(threads, shown, threadId => running(threadId)?.turnId).map(th => {
        const turn = running(th.threadId);
        return turn ? { ...th, items: withCard(th.items, turn) } : th;
      });
    },
    [withCard],
  );
  /** The answer to a change of one chat, for example of its place in the list. */
  const replaceThread = React.useCallback(
    (projectId: string, answer: ResearchThread, activeThreadId?: string) => {
      const [updated] = threadsFromHost(projectId, [answer]);
      const { getSlice, setProjectThreads } = useAppStore.getState();
      const list = getSlice(projectId).threads.map(th => (th.threadId === updated.threadId ? updated : th));
      setProjectThreads(projectId, list, activeThreadId);
      if (activeProjectRef.current === projectId && getSlice(projectId).activeThreadId === updated.threadId)
        setStreamItems(updated.items);
    },
    [threadsFromHost],
  );
  /**
   * Shows what only the host has of chats with a running turn, and ends the turns that this window does not wait for, once
   * the host has their answers. `threads` are as the host has them.
   */
  const settleTurns = React.useCallback(
    (projectId: string, threads: ResearchThread[]) => {
      const registry = sessionRegistryRef.current;
      const { getSlice } = useAppStore.getState();
      for (const th of threads) {
        if (registry.getActiveTurn(projectId, th.threadId)) replaceThread(projectId, th);
        const shown = getSlice(projectId).threads.find(x => x.threadId === th.threadId)?.items ?? [];
        const settled = registry.settle(projectId, th, shown);
        if (settled?.answered) replaceThread(projectId, th);
        else if (settled) {
          const message = translate(localeRef.current, "center.answerLost");
          persistThreadItems(projectId, th.threadId, prev => withLostAnswer(prev, settled.turnId, message));
        }
      }
      setActiveTurnsByThread(registry.snapshotActiveTurns());
    },
    [persistThreadItems, replaceThread],
  );

  /** Brings an archived chat back, to the top of the list. Its turn may have gone on in the meantime. */
  const restoreThread = React.useCallback(
    (projectId: string, { threadId, prevTriage }: { threadId: string; prevTriage: ResearchThread["triage"] }) => {
      void clientRef.current
        ?.request<ResearchThread>("thread.restore", { threadId, triage: prevTriage }, { projectId })
        .then(restored => {
          const { getSlice, setProjectThreads, setUndoArchived } = useAppStore.getState();
          const others = getSlice(projectId).threads.filter(x => x.threadId !== threadId);
          setProjectThreads(projectId, [restored, ...others], threadId);
          replaceThread(projectId, restored, threadId);
          setUndoArchived(projectId, null);
          settleTurns(projectId, [restored]);
        })
        .catch(() => {});
    },
    [replaceThread, settleTurns],
  );

  // Counts project loads. A newer load makes the earlier one stale, also when both are for the same project.
  const projectLoadRef = React.useRef(0);
  const subscribeToProject = React.useCallback(
    async (projectId: string) => {
      dropHeldDecisionForSwitch(projectId);
      const client = clientRef.current;
      if (!client) return;
      const load = ++projectLoadRef.current;
      const stale = () => projectLoadRef.current !== load;
      const prevPid = activeProjectRef.current;
      if (prevPid) {
        const prevSubs = useAppStore.getState().getSlice(prevPid).activeStreamIds;
        if (prevSubs.length > 0) {
          await Promise.all(
            prevSubs.map(sid =>
              client.request("journal.unsubscribe", { streamId: sid }, { projectId: prevPid }).catch(() => {}),
            ),
          );
          if (stale()) return;
          useAppStore.getState().setProjectStreamIds(prevPid, []);
        }
      }
      // Each stream is recorded when its own reply arrives: the project is already on screen while the rest loads, and
      // a switch at that moment must find it. A reply that comes after the switch ends its stream here.
      const keepStream = (sub: { streamId?: string } | null) => {
        const streamId = sub?.streamId;
        if (!streamId) return;
        if (stale()) {
          void client.request("journal.unsubscribe", { streamId }, { projectId }).catch(() => {});
          return;
        }
        const { getSlice, setProjectStreamIds } = useAppStore.getState();
        setProjectStreamIds(projectId, [...getSlice(projectId).activeStreamIds, streamId]);
      };
      if (prevPid !== projectId) {
        setGraphView(undefined);
        setGraphFocusedNodeId(null);
      }
      activeProjectRef.current = projectId;
      setActiveProjectId(projectId);
      selectionRef.current.invalidateProject(projectId);
      setEvidence(null);
      setSelectedAttemptId(null);
      setReviewConflict(null);
      setLeftEvidence(null);
      setRightEvidence(null);
      setCompareLeftId("");
      setCompareRightId("");
      setAlertBanner(prev => (prev && prev.projectId && prev.projectId !== projectId ? null : prev));
      setNoticeBanner(prev => (prev && prev.projectId && prev.projectId !== projectId ? null : prev));
      setWireRecords([]);
      if (terminalSubIdRef.current && prevPid) {
        void client
          .request("terminal.unsubscribe", { streamId: terminalSubIdRef.current }, { projectId: prevPid })
          .catch(() => {});
        terminalSubIdRef.current = null;
      }
      if (terminalStreamSubIdRef.current && prevPid) {
        void client
          .request("stream.unsubscribe", { streamId: terminalStreamSubIdRef.current }, { projectId: prevPid })
          .catch(() => {});
        terminalStreamSubIdRef.current = null;
      }
      terminalIdRef.current = null;
      lastTermSeqRef.current = { gen: 0, seq: 0 };
      setTerminalId(null);
      setTerminalChunks([]);
      setTerminalOutput("");

      const after = seqByProjectRef.current.get(projectId) ?? 0;
      const sub = await client.request(
        "journal.subscribe",
        { afterSequence: after, includeSnapshot: true },
        { projectId },
      );
      keepStream(sub);
      if (stale()) return;
      if (sub.snapshot) {
        setSummary(sub.snapshot);
        seqByProjectRef.current.set(projectId, sub.snapshot.sequence);
      }
      const asked = useAppStore.getState().askThreads();
      // In this order: a turn that ends in between is running for the first and has its answer in the second.
      const subscribed = client.request("harness.events.subscribe", {}, { projectId }).then(
        sub => {
          keepStream(sub);
          // Now, since its events come right after it.
          if (!stale()) sessionRegistryRef.current.takeRunningTurns(projectId, sub.runningTurns ?? []);
        },
        () => {},
      );
      const listed = client.request<{ threads: ResearchThread[] }>("thread.list", {}, { projectId }).then(
        res => ({ threads: res.threads, failed: null }),
        err => ({ threads: null, failed: (err as Error).message }),
      );
      const showThreads = async () => {
        const [{ threads, failed }] = await Promise.all([listed, subscribed]);
        if (stale()) return;
        const loadedThreads = useAppStore
          .getState()
          .setLoadedThreads(projectId, asked, threads && threadsFromHost(projectId, threads));
        if (failed !== null)
          setAlert(translate(localeRef.current, "center.threadsLoadFailed", { message: failed }), projectId);
        const curSlice = useAppStore.getState().getSlice(projectId);
        const curThread = loadedThreads.find(t => t.threadId === curSlice.activeThreadId) ?? loadedThreads[0];
        setStreamItems(curThread?.items ?? []);
        settleTurns(projectId, threads ?? []);
      };
      await Promise.all([
        showThreads(),
        client.request("harness.wire.subscribe", {}, { projectId }).then(keepStream, () => {}),
        refreshProjectState(projectId),
        reconcileOutbox(projectId),
      ]);
    },
    [dropHeldDecisionForSwitch, reconcileOutbox, refreshProjectState, setAlert, settleTurns, threadsFromHost],
  );

  // UX-01 (#80): samples that became ready while the user was elsewhere. Selecting one (rail, recent list or the notice)
  // runs the rest of its open, e.g. the oscillator's guided card, instead of a bare subscribe.
  const pendingSampleLoadsRef = React.useRef(new Map<string, (projectId: string) => Promise<void>>());
  const selectProject = React.useCallback(
    async (projectId: string) => {
      const pending = pendingSampleLoadsRef.current.get(projectId);
      if (!pending) return subscribeToProject(projectId);
      pendingSampleLoadsRef.current.delete(projectId);
      try {
        await pending(projectId);
      } catch (err) {
        setAlert((err as Error).message);
      }
    },
    [subscribeToProject, setAlert],
  );

  const showThread = (projectId: string, threadId: string): boolean => {
    const thread = useAppStore
      .getState()
      .getSlice(projectId)
      .threads.find(th => th.threadId === threadId);
    if (!thread) return false;
    useAppStore.getState().setActiveThreadId(projectId, threadId);
    setStreamItems(thread.items ?? []);
    return true;
  };

  /** A click on an approval notification (#111): its chat, whatever the window was showing. It decides nothing. */
  const openApproval = async (approval: ApprovalTarget) => {
    const client = clientRef.current;
    if (!client) return;
    setViewMode("workspace");
    setGraphFullscreen(false);
    if (!approval) return setLeftRailOpen(true);
    const { projectId, threadId } = approval;
    try {
      if (activeProjectRef.current !== projectId || (threadId && !showThread(projectId, threadId))) {
        const list = await loadProjectList(client);
        if (!list.projects.some(p => p.projectId === projectId)) return;
        await selectProject(projectId);
        // The user chose another project while this one was loading.
        if (activeProjectRef.current !== projectId) return;
      }
      const target = selectionRef.current.select({
        projectId,
        threadId,
        objectKind: "thread",
        objectId: threadId ?? "root",
        inspectorTab: "evidence",
        mode: "compact",
      });
      setDeskRestore({ target, keepThread: true });
      setNavVersion(v => v + 1);
      if (rightIsOverlay) setRightRailOpen(false);
      if (!threadId || !showThread(projectId, threadId)) {
        // A request without a chat is only in Needs You.
        setLeftRailOpen(true);
        return;
      }
      if (leftIsOverlay) setLeftRailOpen(false);
      // The earlier decisions of the chat stand above the approval and would push it out of view again.
      await refreshApprovals(projectId);
      revealApproval();
    } catch (err) {
      setAlert((err as Error).message);
    }
  };

  /** A button of an approval notification (#111). If the decision did not go through, the user has to see that. */
  const decideFromNotice = async ({ projectId, threadId, approvalId, decision, reason }: ApprovalClick) => {
    const failed = await decideApproval(projectId, approvalId, decision, reason);
    if (!failed) return;
    void window.adeptDesktop?.approvalFailed?.();
    await openApproval({ projectId, threadId });
    setAlert(failed, null);
  };

  // Global keyboard shortcuts using physical e.code (works identically in EN and RU layouts)
  React.useEffect(() => {
    const isMac = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");
    const onKey = (e: KeyboardEvent) => {
      const action = matchShortcut(e, isMac);
      const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (action === "command-palette") {
        e.preventDefault();
        setPaletteOpen(v => !v);
        return;
      }
      if (action === "settings") {
        e.preventDefault();
        setViewMode(useAppStore.getState().viewMode === "settings" ? "workspace" : "settings");
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && e.code === "KeyJ") {
        e.preventDefault();
        setDrawerOpen(v => !v);
        return;
      }
      if (action === "toggle-left-rail") {
        e.preventDefault();
        setLeftRailOpen(v => !v);
        return;
      }
      if (action === "toggle-right-rail") {
        e.preventDefault();
        setRightRailOpen(v => !v);
        return;
      }
      if (action === "thread-search") {
        e.preventDefault();
        setThreadSearchOpen(v => !v);
        return;
      }
      if (action === "new-thread") {
        e.preventDefault();
        const pid = activeProjectRef.current;
        const client = clientRef.current;
        if (pid && client) {
          void client
            .request<ResearchThread>("thread.create", { title: t("threads.new") }, { projectId: pid })
            .then(created => {
              const cur = useAppStore.getState().getSlice(pid).threads;
              useAppStore.getState().setProjectThreads(pid, [created, ...cur], created.threadId);
              setStreamItems([]);
            })
            .catch(() => {});
        }
        return;
      }
      if (action === "undo-archive") {
        const pid = activeProjectRef.current;
        const client = clientRef.current;
        const undo = pid ? useAppStore.getState().getSlice(pid).undoArchived : null;
        if (
          pid &&
          client &&
          undo &&
          !["INPUT", "TEXTAREA"].includes((document.activeElement as HTMLElement)?.tagName || "")
        ) {
          e.preventDefault();
          restoreThread(pid, undo);
        }
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          handleNavBack();
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          handleNavForward();
          return;
        }
      }
      if (!mod && !e.altKey) {
        const tag = (document.activeElement as HTMLElement)?.tagName || "";
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        const pid = activeProjectRef.current;
        if (!pid) return;
        const slice = useAppStore.getState().getSlice(pid);
        if (slice.threads.length === 0) return;
        const idx = Math.max(
          0,
          slice.threads.findIndex(th => th.threadId === slice.activeThreadId),
        );
        if (e.code === "KeyJ" || e.code === "KeyK") {
          const nextIdx =
            e.code === "KeyJ"
              ? (idx + 1) % slice.threads.length
              : (idx - 1 + slice.threads.length) % slice.threads.length;
          const nextTh = slice.threads[nextIdx];
          if (nextTh) {
            useAppStore.getState().setActiveThreadId(pid, nextTh.threadId);
            setStreamItems(nextTh.items ?? []);
          }
        } else if (e.code === "Digit1" || e.code === "Digit2" || e.code === "Digit3") {
          const curTh = slice.threads[idx];
          const targetBucket: ThreadTriageBucket =
            e.code === "Digit1" ? "pinned" : e.code === "Digit2" ? "active" : "settled";
          if (curTh && clientRef.current) {
            void clientRef.current
              .request<ResearchThread>(
                "thread.update",
                { threadId: curTh.threadId, triage: targetBucket },
                { projectId: pid },
              )
              .then(updated => replaceThread(pid, updated, updated.threadId))
              .catch(() => {});
          }
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    replaceThread,
    restoreThread,
    setDrawerOpen,
    setLeftRailOpen,
    setPaletteOpen,
    setRightRailOpen,
    setThreadSearchOpen,
    t,
  ]);

  // Main WebSocket connection & subscriptions
  React.useEffect(() => {
    let mounted = true;

    async function init() {
      try {
        const cfg = await resolveBootstrap();
        bootstrapRef.current = cfg;
        if (cfg.clientKind === "desktop" && cfg.platform) {
          document.documentElement.dataset.desktop = cfg.platform;
        }
        void window.adeptDesktop?.setTitleBarTheme?.(theme);
        const client = new WsTransportClient({
          wsUrl: cfg.wsUrl,
          token: cfg.token,
          clientKind: cfg.clientKind,
          locale,
        });
        clientRef.current = client;

        client.onStatus((st, reason) => {
          if (!mounted) return;
          setConnection(st);
          if (st !== "connected") {
            inboxLost();
            hostOrder.connectionLost();
            setComposerPermission(withoutHost);
          }
          setConnectionError(st === "connected" ? "" : reason || "");
        });

        client.onEvent(ev => {
          if (!mounted) return;
          const payload = ev.payload as any;
          if (ev.topic === "host.inbox" && payload) {
            if (hostOrder.takesInbox(payload as InboxState)) setInbox(payload.items);
          } else if (ev.topic === "host.config.changed" && payload) {
            applyHostConfig(payload as HostConfig);
          } else if (ev.topic === "journal.event") {
            const pid = activeProjectRef.current;
            if (pid && payload?.projectId === pid) {
              seqByProjectRef.current.set(pid, ev.seq ?? payload.seq ?? 0);
              void refreshProjectState(pid);
              void reconcileOutbox(pid);
              void refreshApprovals(pid);
              if (payload.type === "TurnCompleted") {
                const { sessionId, turnId } = payload.data;
                const turn = sessionRegistryRef.current.findTurn(sessionId, turnId);
                if (turn && !turn.awaited) {
                  // The host has saved the answer by the time it gets this request.
                  void client
                    .request<ResearchThread>("thread.history", { threadId: turn.threadId }, { projectId: pid })
                    .then(saved => {
                      turn.ended = true;
                      settleTurns(pid, [saved]);
                    })
                    // Without a connection, the next subscription tells.
                    .catch(() => {});
                }
              }
            }
          } else if (ev.topic === "harness.event") {
            const p = payload;
            if (p?.type === "text.delta" && typeof p.text === "string") {
              const turn = sessionRegistryRef.current.addText(p);
              if (turn) changeThreadItems(turn.projectId, turn.threadId, prev => withCard(prev, turn));
            } else if (p?.type === "turn.started") {
              const pid = activeProjectRef.current;
              const take = () => pid && sessionRegistryRef.current.startTurn(pid, p);
              if (pid && take()) {
                setActiveTurnsByThread(sessionRegistryRef.current.snapshotActiveTurns());
                // The host has saved its message before this event.
                void client
                  .request<ResearchThread>("thread.history", { threadId: p.threadId }, { projectId: pid })
                  .then(saved => {
                    // A list of chats from before this turn may have come meanwhile, and the turn was dropped with it.
                    take();
                    settleTurns(pid, [saved]);
                  })
                  // Without a connection, the next subscription tells.
                  .catch(() => {});
              }
            }
          } else if (ev.topic === "harness.wire") {
            setWireRecords(prev => [...prev.slice(-150), payload]);
          } else if (ev.topic === "terminal.data") {
            const tid = String(payload?.terminalId ?? "");
            if (terminalIdRef.current && tid && tid !== terminalIdRef.current) return;
            const raw = String(payload?.data ?? "");
            const gen = Number(payload?.ptyGeneration ?? 1);
            const seq = Number(payload?.seq ?? 0);
            if (gen === lastTermSeqRef.current.gen && seq <= lastTermSeqRef.current.seq && seq > 0) {
              return;
            }
            lastTermSeqRef.current = { gen, seq };
            if (raw) {
              setTerminalChunks(prev => [...prev.slice(-800), { seq, data: raw, ptyGeneration: gen }]);
              setTerminalOutput(prev => (prev + stripAnsi(raw)).slice(-128000));
            }
          } else if (ev.topic === "stream.chunk") {
            const text = String(payload?.text ?? "");
            if (text) {
              setStreamOutput(prev => (prev + text).slice(-128000));
            }
          }
        });

        const syncAfterConnect = async () => {
          const { connection } = hostOrder;
          const [inboxSub, nb, cfgSub] = await Promise.all([
            client.request("host.inbox.subscribe"),
            client.request("project.notebook").catch(() => []),
            client
              .request("host.config.subscribe")
              .then(sub => {
                // Now, not after the slower answers: until then the composer does not know the ceiling.
                applyHostConfig(sub.config, connection);
                return sub;
              })
              .catch(() => null),
            loadAgents(client),
            loadKeychain(client).catch(() => {}),
            loadDiagnostics(client).catch(() => {}),
          ]);
          if (!mounted) return;
          if (hostOrder.takesInbox(inboxSub, connection)) setInbox(inboxSub.items);
          const profs = harnessesRef.current;

          setHostConfigProblem(cfgSub?.configProblem ?? null);

          // Idempotent one-time migration of legacy localStorage reviewer/language prefs to HostConfig
          if (cfgSub?.config) {
            if (!cfgSub.config.meta.migratedFromLocalStorageAt) {
              try {
                const legacyRev = window.localStorage.getItem("adept.reviewerHarness");
                const legacyPin = window.localStorage.getItem("adept.reviewerModelPin");
                if (legacyRev || legacyPin) {
                  const { config } = await client.request("host.config.migrateLocalStorage", {
                    ...(legacyRev ? { reviewerHarness: legacyRev } : {}),
                    ...(legacyPin !== null ? { reviewerModelPin: legacyPin || null } : {}),
                  });
                  applyHostConfig(config, connection);
                }
                window.localStorage.removeItem("adept.reviewerHarness");
                window.localStorage.removeItem("adept.reviewerModelPin");
              } catch {}
            }
          } else if (profs.length > 1) {
            setReviewerHarness(prev => (profs.some(p => p.id === prev) ? prev : profs[1].id));
          }

          if (profs.length > 0) {
            setSelectedHarness(prev => (profs.some(p => p.id === prev) ? prev : profs[0].id));
          }
          setNotebook(nb ?? []);

          let targetProjectId = activeProjectRef.current;
          if (!targetProjectId && cfg.initialProject) {
            try {
              const opened = await client.request("host.projects.open", { root: cfg.initialProject });
              targetProjectId = opened.projectId;
            } catch (err) {
              // The host answered, so this is no lost connection: the other projects stay usable.
              if (!isTooNew(err) && linkOf(err) === null) throw err;
              setAlert(openFailureText(err, cfg.initialProject), null);
            }
          }
          if (!targetProjectId) {
            const list = await loadProjectList(client);
            targetProjectId = list.projects?.[0]?.projectId ?? null;
          }
          if (targetProjectId) {
            await subscribeToProject(targetProjectId);
          }
        };

        client.onReconnect(() => {
          void syncAfterConnect();
        });

        await client.connect();
        if (!mounted) return;
        await syncAfterConnect();
      } catch (err) {
        if (!mounted) return;
        setConnection("reconnecting");
        setConnectionError((err as Error).message);
      }
    }

    void init();
    return () => {
      mounted = false;
      clientRef.current?.close();
    };
  }, []);

  const submitReview = (entry: ClientOutboxEntry, isRetry = false) => reviewSenderRef.current!.submit(entry, isRetry);

  // Runs one review send. SerialReviewSender makes sure only one runs at a time (FUN-02).
  const sendReview = async (entry: ClientOutboxEntry, isRetry: boolean) => {
    const client = clientRef.current;
    if (!client) return;
    sendingReviewRef.current = true;
    setBusy(true);
    setAlert("");
    setNotice("");
    try {
      if (!isRetry) {
        await saveOutboxEntry(entry);
        setOutbox(await listOutboxEntries(entry.projectId));
      }
      const receipt = await client.request(
        "review.submit",
        {
          projectId: entry.projectId,
          bindingId: entry.bindingId,
          candidate: entry.candidate,
          decision: entry.decision,
          requestId: entry.requestId,
          expectedAccepted: entry.expectedAccepted,
          expectedTarget: entry.expectedTarget,
          ...(entry.reason ? { reason: entry.reason } : {}),
        },
        { projectId: entry.projectId, requestId: entry.requestId },
      );
      await clearOutboxEntry(entry.projectId, entry.requestId);
      setOutbox(await listOutboxEntries(entry.projectId));
      setNotice(formatReceiptNotice(locale, receipt), entry.projectId);
      await Promise.all([refreshProjectState(entry.projectId), refreshInbox()]);
    } catch (err) {
      const code = err instanceof ClientRpcError ? err.failure.code : "TRANSPORT_ERROR";
      if (TERMINAL_CONFLICT_CODES.has(code)) {
        await clearOutboxEntry(entry.projectId, entry.requestId);
        setOutbox(await listOutboxEntries(entry.projectId));
        const winning = err instanceof ClientRpcError ? (err.failure.details as any)?.review : null;
        if (code === "INVALID_REQUEST" && isLegacyReasonlessReject(entry)) {
          // FUN-02: an outbox entry from before reasons were required. If it was committed after all, show its
          // receipt; otherwise the host refused it, so it is gone and the user has to reject again with a reason.
          const committed = await client
            .request("journal.receipt", { requestId: entry.requestId }, { projectId: entry.projectId })
            .catch(() => null);
          if (committed) {
            setNotice(formatReceiptNotice(locale, committed), entry.projectId);
            await Promise.all([refreshProjectState(entry.projectId), refreshInbox()]);
          } else {
            setAlert(
              t("decision.legacyRejectCleared", { candidate: entry.candidate, requestId: entry.requestId }),
              entry.projectId,
            );
          }
          return;
        }
        if (code === "REVIEW_CONFLICT") {
          setReviewConflict({
            candidate: entry.candidate,
            attemptedDecision: entry.decision,
            winningReceipt: winning && typeof winning === "object" ? winning : null,
            message: (err as Error).message,
          });
        }
        setAlert(
          `${code} · ${(err as Error).message}${winning?.decision ? " · " + formatReceiptNotice(locale, winning) : ""}`,
          entry.projectId,
        );
      } else {
        setAlert(t("notice.reviewStatusCheck", { message: (err as Error).message }), entry.projectId);
      }
    } finally {
      sendingReviewRef.current = false;
      setBusy(false);
    }
  };
  sendReviewRef.current = sendReview;

  /** FUN-02: the user confirmed a decision. Hold it for 10 s; returns false if nothing was held. */
  const handleDecideReview = (candidate: string, decision: Decision, returnFocusTo: string): boolean => {
    if (!summary || summary.projectId !== activeProjectRef.current) return false;
    const entry = buildDecisionEntry(summary, candidate, decision, reasons[candidate], crypto.randomUUID(), new Date());
    if (!entry) return false;
    setHoldReturnFocus(returnFocusTo);
    return decisionHoldRef.current!.hold(entry);
  };

  const handleUndoDecision = () => {
    const undone = decisionHoldRef.current?.undo();
    if (undone) setNotice(t("decision.undone", { candidate: undone.candidate }), undone.projectId);
  };

  const handleRunChecks = async () => {
    const client = clientRef.current;
    const originProjectId = activeProjectRef.current;
    if (!client || !originProjectId) return;
    const originThreadId = useAppStore.getState().getSlice(originProjectId).activeThreadId;
    setBusy(true);
    setAlert("");
    try {
      const [cas, units] = await Promise.all([
        client.request("science.cas.verify", { mode: "oscillator", massKg: 1, stiffnessNm: 9 }),
        client.request("science.units.check", { massKg: 1, stiffnessNm: 9 }),
      ]);
      const now = Date.now();
      const casParams = {
        criterion: String(cas.criterion ?? "SymPy"),
        period: Number(cas.period ?? 0).toFixed(6),
      };
      const unitsText = unitsCardText(units);
      persistThreadItems(originProjectId, originThreadId, prev => [
        ...prev,
        {
          id: `cas-${now}`,
          kind: "cas",
          title: t("center.casTitle"),
          titleKey: "center.casTitle",
          passed: Boolean(cas.passed),
          body: t("center.casObserved", casParams),
          bodyKey: "center.casObserved",
          bodyParams: casParams,
          tex: cas.formulaLatex || String.raw`m\ddot{x} + kx = 0 \implies T = 2\pi\sqrt{\frac{m}{k}}`,
        },
        {
          id: `units-${now}`,
          kind: "units",
          title: t("center.unitsTitle"),
          titleKey: "center.unitsTitle",
          passed: units.passed,
          body: t(unitsText.key, unitsText.params),
          bodyKey: unitsText.key,
          bodyParams: unitsText.params,
        },
      ]);
    } catch (err) {
      setAlert((err as Error).message, originProjectId);
    } finally {
      setBusy(false);
    }
  };

  React.useEffect(() => {
    const pid = activeProjectId;
    const client = clientRef.current;
    if (!pid || !client || !compareLeftId || !compareRightId || compareLeftId === compareRightId) {
      return;
    }
    const reqSeq = ++compareReqSeqRef.current;
    const loadEvidence = async (attemptId: string) => {
      const ev = await client.request<any>("graph.evidence.get", { attemptId }, { projectId: pid });
      const figure = ev.manifest.artifacts.find(a => a.kind === "figure" && a.origin === "numeric");
      if (!figure) return ev;
      return {
        ...ev,
        plot: await artifact(
          (m, p) => client.request(m, p, { projectId: pid }),
          {
            attemptId,
            artifactId: figure.artifactId,
            digest: figure.seriesDigest,
          },
          t,
        ),
      };
    };
    void Promise.all([
      client
        .request("graph.compare", { leftId: compareLeftId, rightId: compareRightId }, { projectId: pid })
        .catch(() => null),
      loadEvidence(compareLeftId).catch(() => null),
      loadEvidence(compareRightId).catch(() => null),
    ]).then(async ([cmp, leftEv, rightEv]) => {
      const l = leftEv?.plot,
        r = rightEv?.plot;
      if (l && r) {
        const axes = ["xAxis", "yAxis"];
        if (axes.some(k => l[k].semanticId !== r[k].semanticId)) rightEv.plot = null;
        else if (axes.some(k => l[k].unit !== r[k].unit)) {
          const fields = g => ({ xAxis: g.xAxis, yAxis: g.yAxis });
          const conversion = await client
            .request<any>("plot.convertAxes", { left: fields(l), right: fields(r) }, { projectId: pid })
            .catch(() => null);
          if (!conversion) rightEv.plot = null;
          else {
            const [x, y] = conversion;
            rightEv.plot = {
              ...r,
              xAxis: l.xAxis,
              yAxis: l.yAxis,
              conversion,
              series: r.series.map(s => ({
                ...s,
                x: s.x.map(n => n * x.scale + x.offset),
                y: s.y.map(n => (n == null ? null : n * y.scale + y.offset)),
                yErr: s.yErr?.map(n => (n == null ? null : n * Math.abs(y.scale))),
                yLow: s.yLow?.map(n => (n == null ? null : n * y.scale + y.offset)),
                yHigh: s.yHigh?.map(n => (n == null ? null : n * y.scale + y.offset)),
              })),
            };
          }
        }
      }
      if (compareReqSeqRef.current !== reqSeq || activeProjectRef.current !== pid) return;
      setComparison(cmp);
      setLeftEvidence(leftEv);
      setRightEvidence(rightEv);
    });
  }, [activeProjectId, compareLeftId, compareRightId]);

  const handleOpenCrossReviewModal = async (overrideAttemptId?: string) => {
    const originProjectId = activeProjectRef.current;
    const client = clientRef.current;
    if (!originProjectId || !client) return;
    const attempts: any[] = summary?.attempts ?? [];
    const candidateId = overrideAttemptId ?? selectedAttemptId;
    const targetAttempt =
      (candidateId && attempts.some(a => a.id === candidateId) ? candidateId : null) ??
      attempts[attempts.length - 1]?.id ??
      null;
    if (!targetAttempt) {
      setAlert(t("center.runSampleFirstError"), originProjectId);
      return;
    }
    setReviewModalOpen(true);
    setLoadingReviewPreview(true);
    setReviewPreview(null);
    try {
      const prev = await client.request(
        "review.packet.preview",
        {
          attempt: targetAttempt,
          bindingId:
            (summary?.attempts.find(x => x.id === targetAttempt) as any)?.bindingId ??
            summary?.bindingId ??
            "oscillator.period",
        },
        { projectId: originProjectId },
      );
      setReviewPreview(prev);
    } catch (err) {
      setAlert((err as Error).message, originProjectId);
      setReviewModalOpen(false);
    } finally {
      setLoadingReviewPreview(false);
    }
  };

  const handleConfirmCrossReview = async () => {
    const originProjectId = activeProjectRef.current;
    const client = clientRef.current;
    if (!originProjectId || !client || !reviewPreview) return;
    const originThreadId = useAppStore.getState().getSlice(originProjectId).activeThreadId;
    setReviewModalOpen(false);
    setBusy(true);
    setAlert("");
    setNotice(t("center.reviewDispatching"), originProjectId);
    try {
      const dispatched = await client.request(
        "review.dispatch",
        {
          attempt: reviewPreview.attemptId,
          bindingId: reviewPreview.bindingId,
          reviewerProfileId: reviewerHarness,
          ...(reviewerModelPin ? { reviewerModel: reviewerModelPin } : {}),
          expectedPacketDigest: reviewPreview.digest,
        },
        { projectId: originProjectId },
      );
      await Promise.all([refreshProjectState(originProjectId), refreshInbox()]);
      const reviewMetaParams = {
        verdict: String(dispatched.verdict ?? ""),
        digest: String(dispatched.evidencePacketDigest || "").slice(0, 10),
      };
      persistThreadItems(originProjectId, originThreadId, prev => [
        ...prev,
        {
          id: dispatched.reviewId,
          kind: "review",
          title: t("center.crossReviewTitle", { reviewer: reviewerHarness }),
          titleKey: "center.crossReviewTitle",
          titleParams: { reviewer: reviewerHarness },
          passed: dispatched.verdict === "approve",
          meta: t("center.reviewMeta", reviewMetaParams),
          metaKey: "center.reviewMeta",
          metaParams: reviewMetaParams,
          body: dispatched.summary,
          attemptRefs: [reviewPreview.attemptId],
        },
      ]);
      setNotice("");
      if (activeProjectRef.current === originProjectId) {
        setInspectorTab("graph");
      }
    } catch (err) {
      setNotice("");
      setAlert(startError(t, err), originProjectId);
    } finally {
      setBusy(false);
    }
  };

  const handleLoadModels = React.useCallback((profileId: string, refresh = false) => {
    const client = clientRef.current;
    if (!client) return;
    setLoadingProfileId(profileId);
    void client
      .request(
        "harness.models.list",
        { profileId, refresh },
        activeProjectRef.current ? { projectId: activeProjectRef.current } : undefined,
      )
      .then(res => {
        if ("profileId" in res) {
          setModelsByProfile(prev => ({ ...prev, [res.profileId]: res }));
        }
      })
      .catch(err => {
        const msg = (err as Error)?.message || "Model discovery failed";
        setModelsByProfile(prev => {
          const existing = prev[profileId];
          const profName = harnessesRef.current.find(h => h.id === profileId)?.name ?? profileId;
          return {
            ...prev,
            [profileId]: {
              ...(existing ?? {
                profileId,
                models: [{ id: "", label: `${profName} Default`, isDefault: true }],
              }),
              status: "timeout",
              message: msg,
            },
          };
        });
      })
      .finally(() => {
        setLoadingProfileId(curr => (curr === profileId ? null : curr));
      });
  }, []);

  const executeTurn = async (opts: {
    userText: string;
    effectiveMode: ComposerMode;
    clearDraft: boolean;
    mutating?: boolean;
    taskId?: string;
    approvedSessionId?: string;
    approvedPlanId?: string;
    approvedPlanRevision?: number;
    approvedPlanDigest?: string;
  }) => {
    const originProjectId = activeProjectRef.current;
    const client = clientRef.current;
    const userText = opts.userText.trim();
    if (!originProjectId || !client || !userText) return;
    let originSlice = useAppStore.getState().getSlice(originProjectId);
    let originThreadId = originSlice.activeThreadId ?? originSlice.threads[0]?.threadId ?? null;
    if (!originThreadId) {
      try {
        const created = await client.request<ResearchThread>(
          "thread.create",
          { title: t("threads.new") },
          { projectId: originProjectId },
        );
        const cur = useAppStore.getState().getSlice(originProjectId).threads;
        useAppStore.getState().setProjectThreads(originProjectId, [created, ...cur], created.threadId);
        originThreadId = created.threadId;
      } catch (err) {
        setAlert((err as Error).message, originProjectId);
        return;
      }
    }

    const profileDisplayName = harnesses.find(h => h.id === selectedHarness)?.name ?? selectedHarness;
    const resolvedDefault = modelsByProfile[selectedHarness]?.resolvedDefaultModel;
    const initialModelLabel = modelPin || resolvedDefault || "";
    const activeTitle = initialModelLabel ? `${profileDisplayName} · ${initialModelLabel}` : profileDisplayName;
    const startedAt = Date.now();
    // The host uses this ID, so the message is saved with it before the turn is sent, and approvals find the card (UX-02).
    const turnId = crypto.randomUUID();
    const pendingId = answerCardId(turnId);
    const sessionKey = makeSessionKey(originProjectId, originThreadId, selectedHarness, modelPin, permissionMode);
    pendingTurnStartRef.current = startedAt;

    if (opts.clearDraft) setPrompt("");
    setAlert("");
    const retryContext: NonNullable<WorkbenchItem["retryContext"]> = {
      prompt: userText,
      mode: opts.effectiveMode,
    };

    const appendInitial = (prev: WorkbenchItem[]): WorkbenchItem[] => [
      ...prev,
      {
        id: `user-${startedAt}`,
        kind: "user",
        title: `${opts.effectiveMode.toUpperCase()} · ${profileDisplayName} (${permissionMode})`,
        body: userText,
        turnId,
      },
      {
        id: pendingId,
        kind: "assistant",
        title: activeTitle,
        body: "",
        status: "thinking",
        startedAt,
        retryContext,
        turnId,
      },
    ];
    persistThreadItems(originProjectId, originThreadId, appendInitial);

    // Mark thread active immediately (even while session.start is in flight)
    const activeTurn: ActiveTurnRecord = {
      projectId: originProjectId,
      threadId: originThreadId,
      cardId: pendingId,
      sessionId: sessionRegistryRef.current.getSession(sessionKey) ?? "",
      startedAt,
      profileId: selectedHarness,
      turnId,
      live: { textStart: 0, text: "" },
      awaited: true,
    };
    sessionRegistryRef.current.setActiveTurn(activeTurn);
    setActiveTurnsByThread(sessionRegistryRef.current.snapshotActiveTurns());
    let sent = false;

    try {
      if (!opts.approvedSessionId && sessionRegistryRef.current.hasSessions(originProjectId, originThreadId)) {
        // The turn must go to a session that really has the mode the composer shows.
        const { sessions } = await client.request<{
          sessions: Array<{ sessionId: string; permissionMode: PermissionMode }>;
        }>("harness.session.list", {}, { projectId: originProjectId });
        sessionRegistryRef.current.refileThread(originProjectId, originThreadId, sessions);
      }
      let sid = opts.approvedSessionId ?? sessionRegistryRef.current.getSession(sessionKey);
      if (!sid) {
        const started = await client.request(
          "harness.session.start",
          {
            profileId: selectedHarness,
            model: modelPin || null,
            permissionMode,
            allowUnverifiedAuth: true,
          },
          { projectId: originProjectId },
        );
        sid = String(started.sessionId);
        sessionRegistryRef.current.setSession(sessionKey, sid);
      }
      activeTurn.sessionId = sid;
      setActiveTurnsByThread(sessionRegistryRef.current.snapshotActiveTurns());

      const taskId = opts.taskId || `task-${startedAt}-${Math.random().toString(36).slice(2, 6)}`;
      const isMutatingTurn = opts.mutating ?? (opts.effectiveMode === "research" && agreePlanFirst);
      sent = true;
      const turn = await client.request(
        "harness.turn.send",
        {
          sessionId: sid,
          turnId,
          threadId: originThreadId,
          taskId,
          prompt: userText,
          mode: opts.effectiveMode,
          ...(isMutatingTurn ? { mutating: true } : {}),
          ...(opts.approvedPlanId ? { approvedPlanId: opts.approvedPlanId } : {}),
          ...(opts.approvedPlanRevision !== undefined ? { approvedPlanRevision: opts.approvedPlanRevision } : {}),
          ...(opts.approvedPlanDigest ? { approvedPlanDigest: opts.approvedPlanDigest } : {}),
          agentLang,
          manuscriptLang,
          ...(modelPin ? { pinnedModel: modelPin } : {}),
          awaitCompletion: true,
        },
        { projectId: originProjectId },
      );
      const elapsedMs = Date.now() - startedAt;
      const finalStatus: WorkbenchItem["status"] =
        turn?.outcome === "cancelled"
          ? "cancelled"
          : turn?.outcome === "failed" || turn?.outcome === "stop_unconfirmed"
            ? "error"
            : "done";
      const resolveDisplayLabel = (profileId: string, modelId?: string | null): string => {
        if (!modelId) return "";
        const list = modelsByProfile[profileId]?.models ?? [];
        const hit = list.find(m => m.id === modelId);
        return hit?.label || modelId;
      };
      const resolvedModelId: string | null =
        typeof turn?.resolvedModel === "string" && turn.resolvedModel.trim() ? turn.resolvedModel.trim() : null;
      const requestedModelId: string | null =
        typeof turn?.requestedModel === "string" && turn.requestedModel.trim()
          ? turn.requestedModel.trim()
          : modelPin || null;
      const displayModel = resolveDisplayLabel(selectedHarness, resolvedModelId || requestedModelId);
      const resolvedTitle = displayModel ? `${profileDisplayName} · ${displayModel}` : activeTitle;
      const modelProvenance =
        resolvedModelId || requestedModelId || turn?.modelSelectionVerified !== undefined
          ? {
              requestedModel: requestedModelId,
              resolvedModel: resolvedModelId,
              displayLabel: displayModel || undefined,
              verified: Boolean(turn?.modelSelectionVerified),
              ...(typeof turn?.modelVerificationReason === "string" && turn.modelVerificationReason
                ? { warning: turn.modelVerificationReason }
                : {}),
            }
          : undefined;
      const errorMessage: string | undefined =
        typeof turn?.error === "string" && turn.error.trim().length > 0 ? turn.error : undefined;
      const errorCode: string | undefined =
        typeof turn?.errorCode === "string" && turn.errorCode.trim().length > 0 ? turn.errorCode : undefined;

      if (turn?.fallbackNotice?.from && turn?.fallbackNotice?.to) {
        setNotice(
          t("center.autoFallbackNotice", {
            from: String(turn.fallbackNotice.from),
            to: String(turn.fallbackNotice.to),
          }),
          originProjectId,
        );
      }

      persistThreadItems(originProjectId, originThreadId, prev => {
        const idx = prev.findIndex(x => x.id === pendingId);
        const rawBody = wholeAnswer(idx >= 0 ? prev[idx].body : "", turn?.text);
        const missingChars = rawBody === turn?.text ? undefined : prev[idx]?.missingChars;
        // P2-3: When a ProposedPlan is returned, replace the pending assistant card in-place with
        // one unified plan card (keeping raw agent text inside a collapsed <details>).
        if (turn?.proposedPlan) {
          const planCard: WorkbenchItem = {
            id: `plan-${turn.proposedPlan.planId}`,
            kind: "plan",
            title: turn.proposedPlan.title,
            body: rawBody,
            status: finalStatus,
            elapsedMs,
            ...(typeof turn?.turnId === "string" ? { turnId: turn.turnId } : {}),
            ...(modelProvenance ? { modelProvenance } : {}),
            plan: turn.proposedPlan,
            retryContext,
          };
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = planCard;
            return copy;
          }
          return [...prev, planCard];
        }
        if (idx >= 0) {
          const copy = [...prev];
          const existing = copy[idx];
          copy[idx] = {
            ...existing,
            title: resolvedTitle,
            body: rawBody,
            missingChars,
            status: finalStatus,
            elapsedMs,
            ...(typeof turn?.turnId === "string" ? { turnId: turn.turnId } : {}),
            ...(modelProvenance ? { modelProvenance } : {}),
            ...(errorMessage ? { errorMessage } : {}),
            ...(errorCode ? { errorCode } : {}),
            retryContext,
          };
          return copy;
        }
        return [
          ...prev,
          {
            id: `turn-${turn?.turnId ?? startedAt}`,
            kind: "assistant",
            title: resolvedTitle,
            body: turn?.text || "",
            status: finalStatus,
            elapsedMs,
            ...(typeof turn?.turnId === "string" ? { turnId: turn.turnId } : {}),
            ...(modelProvenance ? { modelProvenance } : {}),
            ...(errorMessage ? { errorMessage } : {}),
            ...(errorCode ? { errorCode } : {}),
            retryContext,
          },
        ];
      });
      if (turn?.outcome === "completed" || errorCode === "modelNotFound") {
        handleLoadModels(selectedHarness, false);
      }
      if (activeProjectRef.current === originProjectId) {
        await refreshProjectState(originProjectId);
      }
      void refreshInbox();
    } catch (err) {
      if (sent && err instanceof ClientRpcError && err.failure.code === "TRANSPORT_ERROR") {
        // The host may go on with the turn. The next subscription tells, and until then the card stays as it is.
        activeTurn.awaited = false;
        return;
      }
      if (err instanceof ClientRpcError && err.failure.code === "HARNESS_UNAVAILABLE") {
        sessionRegistryRef.current.deleteSession(sessionKey);
      }
      const msg = startError(t, err);
      const elapsedMs = Date.now() - startedAt;
      setAlert(msg, originProjectId);
      persistThreadItems(originProjectId, originThreadId, prev => {
        const idx = prev.findIndex(x => x.id === pendingId);
        if (idx < 0) return prev;
        const copy = [...prev];
        copy[idx] = {
          ...copy[idx],
          status: "error",
          elapsedMs,
          errorMessage: msg,
          retryContext,
        };
        return copy;
      });
    } finally {
      if (activeTurn.awaited) {
        sessionRegistryRef.current.clearActiveTurn(originProjectId, originThreadId);
        // The host may have started the next one from the queue before its answer came here.
        const next = sessionRegistryRef.current.getActiveTurn(originProjectId, originThreadId);
        if (next) changeThreadItems(originProjectId, originThreadId, prev => withCard(prev, next));
      }
      setActiveTurnsByThread(sessionRegistryRef.current.snapshotActiveTurns());
    }
  };

  const resolveActiveThreadSessionId = (): string | null => {
    const pid = activeProjectRef.current;
    if (!pid) return null;
    const tid = useAppStore.getState().getSlice(pid).activeThreadId;
    if (!tid) return null;
    const activeTurn = sessionRegistryRef.current.getActiveTurn(pid, tid);
    if (activeTurn?.sessionId) return activeTurn.sessionId;
    const key = makeSessionKey(pid, tid, selectedHarness, modelPin, permissionMode);
    return sessionRegistryRef.current.getSession(key) ?? null;
  };

  const handleSendTurn = async () => {
    await executeTurn({ userText: prompt, effectiveMode: mode, clearDraft: true });
  };

  const handleRetryTurn = async (retryCtx: NonNullable<WorkbenchItem["retryContext"]>) => {
    await executeTurn({
      userText: retryCtx.prompt,
      effectiveMode: retryCtx.mode as ComposerMode,
      clearDraft: false,
    });
  };

  const handleCancelTurn = async () => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    const sid = resolveActiveThreadSessionId();
    if (!pid || !client || !sid) return;
    try {
      await client.request("harness.turn.cancel", { sessionId: sid }, { projectId: pid });
    } catch {}
  };

  const handleLoadEvidence = async (
    attemptId: string,
    opts: { pushHistory?: boolean; targetTab?: InspectorTab; preserveScroll?: boolean } = {},
  ) => {
    const { pushHistory = true, targetTab = "evidence", preserveScroll = false } = opts;
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    setSelectedAttemptId(attemptId);
    setRightRailOpen(true);
    setInspectorTab(targetTab);
    if (pushHistory) {
      selectionRef.current.updateCurrent({ scienceViews: captureScienceViews() });
      restoreScienceViews();
      selectionRef.current.select({
        projectId: pid,
        threadId: useAppStore.getState().getSlice(pid).activeThreadId,
        objectKind: "attempt",
        objectId: attemptId,
        inspectorTab: targetTab,
        filter,
        scrollPosition: 0,
        graphDepth,
        graphView,
        graphFullscreen,
        focusedNodeId: graphFocusedNodeId,
        compare:
          compareLeftId && compareRightId
            ? { leftAttemptId: compareLeftId, rightAttemptId: compareRightId, mode: compareMode }
            : undefined,
      });
      selectionRef.current.saveToStorage();
      setNavVersion(v => v + 1);
    }
    const token = selectionRef.current.beginRequest(pid, attemptId);
    try {
      const ev = await client.request("graph.evidence.get", { attemptId }, { projectId: pid });
      if (!selectionRef.current.isCurrentRequest(token, pid, attemptId)) {
        return; // Discard stale RPC response from previous project or earlier R1->R2->R1 click
      }
      setEvidence(ev);
      if (!preserveScroll) {
        requestAnimationFrame(() => {
          if (inspectorScrollRef.current) inspectorScrollRef.current.scrollTop = 0;
        });
      }
    } catch (err) {
      if (selectionRef.current.isCurrentRequest(token, pid, attemptId)) {
        setAlert((err as Error).message, pid);
      }
    }
  };

  const handleSelectInspectorTab = (nextTab: InspectorTab) => {
    const pid = activeProjectRef.current;
    setInspectorTab(nextTab);
    if (pid) {
      selectionRef.current.updateCurrent({ scienceViews: captureScienceViews() });
      restoreScienceViews();
      selectionRef.current.select({
        projectId: pid,
        threadId: useAppStore.getState().getSlice(pid).activeThreadId,
        objectKind: nextTab === "graph" ? "graph" : nextTab === "notebook" ? "notebook" : "attempt",
        objectId: selectedAttemptId || "root",
        inspectorTab: nextTab,
        filter,
        scrollPosition: inspectorScrollRef.current?.scrollTop ?? 0,
        graphDepth,
        graphView,
        graphFullscreen,
        focusedNodeId: graphFocusedNodeId,
        compare:
          compareLeftId && compareRightId
            ? { leftAttemptId: compareLeftId, rightAttemptId: compareRightId, mode: compareMode }
            : undefined,
      });
      selectionRef.current.saveToStorage();
      setNavVersion(v => v + 1);
    }
  };

  const handleSelectAttemptFromGraph = (attemptId: string) => {
    const pid = activeProjectRef.current;
    if (pid) {
      // Snapshot current graph context BEFORE navigating to the clicked attempt's evidence
      selectionRef.current.updateCurrent({
        inspectorTab: "graph",
        graphDepth,
        graphView,
        graphFullscreen,
        focusedNodeId: graphFocusedNodeId,
        filter,
        scrollPosition: inspectorScrollRef.current?.scrollTop ?? 0,
      });
    }
    setGraphFullscreen(false);
    void handleLoadEvidence(attemptId, { pushHistory: true, targetTab: "evidence" });
  };

  const applyRestoredSelection = async (sel: ScientificSelection | null) => {
    if (!sel) return;
    setNavVersion(v => v + 1);
    if (sel.projectId !== activeProjectRef.current) {
      await subscribeToProject(sel.projectId);
    }
    setDeskRestore({ target: sel });
    restoreScienceViews(sel.scienceViews);
    setScienceEpoch(v => v + 1);
    if (sel.filter !== undefined) setFilter(sel.filter);
    setGraphView(sel.graphView);
    if (sel.graphDepth !== undefined) setGraphDepth(sel.graphDepth);
    setGraphFullscreen(Boolean(sel.graphFullscreen));
    setGraphFocusedNodeId(sel.focusedNodeId ?? null);
    if (sel.compare) {
      setCompareLeftId(sel.compare.leftAttemptId);
      setCompareRightId(sel.compare.rightAttemptId);
      setCompareMode(sel.compare.mode);
    }
    setRightRailOpen(!sel.workspaceTab || window.innerWidth >= 1280);
    setInspectorTab(sel.inspectorTab);
    if (sel.workspaceTab) return;
    if (["attempt", "compare", "graph"].includes(sel.objectKind) && sel.objectId && sel.objectId !== "root") {
      await handleLoadEvidence(sel.objectId, {
        pushHistory: false,
        targetTab: sel.inspectorTab,
        preserveScroll: true,
      });
    }
    if (sel.scrollPosition !== undefined) {
      requestAnimationFrame(() => {
        if (inspectorScrollRef.current) inspectorScrollRef.current.scrollTop = sel.scrollPosition!;
      });
    }
    if (sel.focusTestId) {
      requestAnimationFrame(() => {
        const el = document.querySelector(`[data-testid="${sel.focusTestId}"]`) as HTMLElement | null;
        el?.focus();
      });
    }
  };

  const handleNavBack = () => {
    selectionRef.current.updateCurrent({ scienceViews: captureScienceViews() });
    const target = selectionRef.current.back(sel => projects.some(p => p.projectId === sel.projectId));
    void applyRestoredSelection(target);
  };

  const handleNavForward = () => {
    selectionRef.current.updateCurrent({ scienceViews: captureScienceViews() });
    const target = selectionRef.current.forward(sel => projects.some(p => p.projectId === sel.projectId));
    void applyRestoredSelection(target);
  };

  const handleOpenProject = async () => {
    const client = clientRef.current;
    if (!client) return;
    let picked: string | null = null;
    if (window.adeptDesktop?.pickProject) {
      picked = await window.adeptDesktop.pickProject();
    } else {
      picked = window.prompt(t("notice.openProjectPrompt"));
    }
    if (!picked) return;
    dropHeldDecisionForSwitch(null);
    try {
      const opened = await client.request("host.projects.open", { root: picked });
      await subscribeToProject(opened.projectId);
    } catch (err) {
      setAlert(openFailureText(err, picked));
    }
  };

  const refreshProjectList = async () => {
    const client = clientRef.current;
    if (!client) return;
    try {
      await loadProjectList(client);
    } catch {
      // The next refresh picks the list up again.
    }
  };

  /** Welcome recents (FUN-03): select an open project, or reopen a closed one without creating anything. */
  const handleOpenRecent = async (entry: HostRecentProject) => {
    const client = clientRef.current;
    if (!client || !entry.available) return;
    if (entry.isOpen) {
      // A sample that became ready in the background still finishes its open here (UX-01).
      await selectProject(entry.projectId);
      return;
    }
    // Closed samples reopen like their tutorial card: one open at a time, with progress (UX-01).
    if (entry.sampleKind === "oscillator") {
      await handleOpenOscillatorSample();
      return;
    }
    if (entry.sampleKind) {
      await openGallerySample(entry.sampleKind);
      await refreshProjectList();
      return;
    }
    try {
      const opened = await client.request("host.projects.open", {
        root: entry.root,
        mustExist: true,
        expectedProjectId: entry.projectId,
      });
      await subscribeToProject(opened.projectId);
    } catch (err) {
      setAlert(openFailureText(err, entry.root));
      await refreshProjectList();
    }
  };

  /** Projects panel "Close project" (FUN-03): the host refuses while the project has active work (ATTEMPT_ACTIVE). */
  const handleCloseProject = async (projectId: string) => {
    const client = clientRef.current;
    if (!client) return;
    try {
      await client.request("host.projects.close", { projectId });
    } catch (err) {
      const busy = err instanceof ClientRpcError && err.failure.code === "ATTEMPT_ACTIVE";
      setAlert(busy ? t("notice.projectBusy") : (err as Error).message);
      return;
    }
    // A held decision for the closed project can no longer be sent: dismiss its bar now, not when the timer ends (FUN-02).
    const hold = decisionHoldRef.current;
    if (hold?.current?.entry.projectId === projectId) {
      const candidate = hold.current.entry.candidate;
      hold.undo();
      setNoticeBanner({ projectId: null, text: t("decision.droppedNotActive", { candidate }) });
    }
    useAppStore.getState().setProjectStreamIds(projectId, []);
    seqByProjectRef.current.delete(projectId);
    // A sample closed before it was selected reopens through host.sample.open, not a stale pending load (UX-01).
    pendingSampleLoadsRef.current.delete(projectId);
    const list = await loadProjectList(client).catch(() => null);
    if (activeProjectRef.current !== projectId) return;
    const next = list?.projects?.[0]?.projectId;
    if (next) {
      await selectProject(next);
    } else {
      // It may still be loading.
      projectLoadRef.current++;
      activeProjectRef.current = null;
      setActiveProjectId(null);
      setSummary(null);
      setGraph(null);
      setEvidence(null);
      setSelectedAttemptId(null);
      setStreamItems([]);
    }
  };

  const dismissRestoreNotice = (at: string) => {
    setDismissedRestoreAt(at);
    try {
      window.localStorage.setItem(RESTORE_NOTICE_DISMISSED_KEY, at);
    } catch {
      // Without storage the notice stays dismissed until the window reloads.
    }
  };

  /** The user can act on a project from a newer build, or with a link, so these failures are translated. */
  const openFailureText = (err: unknown, root: string): string => {
    const name = formatRootName(root);
    if (isTooNew(err)) return t("notice.projectTooNew", { name });
    const link = linkOf(err);
    return link === null ? (err as Error).message : t("notice.projectHasLink", { name, link });
  };

  const restoreSkipReason = (skip: HostRestoreReport["skipped"][number]): string => {
    const { code } = skip;
    const link = linkIn(skip);
    if (link !== null) return t("restore.reasonHasLink", { link });
    if (code === "PROJECT_NOT_FOUND") return t("restore.reasonNotFound");
    if (code === "PROJECT_MISMATCH") return t("restore.reasonMismatch");
    if (code === "PROJECT_LOCKED") return t("restore.reasonLocked");
    if (code === "RESOURCE_LIMIT_EXCEEDED") return t("restore.reasonTimeout");
    if (code === "PROJECT_TOO_NEW") return t("restore.reasonTooNew");
    return t("restore.reasonOther", { code });
  };

  const handleOpenTerminal = async () => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    try {
      if (terminalSubIdRef.current) {
        await client
          .request("terminal.unsubscribe", { streamId: terminalSubIdRef.current }, { projectId: pid })
          .catch(() => {});
        terminalSubIdRef.current = null;
      }
      if (terminalStreamSubIdRef.current) {
        await client
          .request("stream.unsubscribe", { streamId: terminalStreamSubIdRef.current }, { projectId: pid })
          .catch(() => {});
        terminalStreamSubIdRef.current = null;
      }
      const term = await client.request("terminal.open", { cols: 100, rows: 24 }, { projectId: pid });
      terminalIdRef.current = term.terminalId;
      lastTermSeqRef.current = { gen: term.ptyGeneration, seq: 0 };
      setTerminalId(term.terminalId);
      setTerminalChunks([]);
      setTerminalOutput("");
      const sub = await client
        .request("terminal.subscribe", { terminalId: term.terminalId }, { projectId: pid })
        .catch(() => null);
      if (sub?.streamId) terminalSubIdRef.current = sub.streamId;
      if (sub?.buffer) {
        const { buffer, seq, ptyGeneration: gen = term.ptyGeneration } = sub;
        lastTermSeqRef.current = { gen, seq };
        setTerminalChunks([{ seq, data: buffer, ptyGeneration: gen, isReplay: true }]);
        setTerminalOutput(stripAnsi(buffer).slice(-128000));
      }
      const streamSub = await client
        .request("stream.subscribe", { streamId: `term-${term.terminalId}` }, { projectId: pid })
        .catch(() => null);
      if (streamSub?.subscriptionId) terminalStreamSubIdRef.current = streamSub.subscriptionId;
    } catch (err) {
      setAlert((err as Error).message);
    }
  };

  const handleCloseTerminal = async () => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client || !terminalId || terminalId !== terminalIdRef.current) return;
    // From now on nothing goes to this terminal, although it is shown until the host has ended the shell. xterm also sends
    // input by itself, for example when it loses the focus.
    terminalIdRef.current = null;
    if (terminalSubIdRef.current) {
      await client
        .request("terminal.unsubscribe", { streamId: terminalSubIdRef.current }, { projectId: pid })
        .catch(() => {});
      terminalSubIdRef.current = null;
    }
    if (terminalStreamSubIdRef.current) {
      await client
        .request("stream.unsubscribe", { streamId: terminalStreamSubIdRef.current }, { projectId: pid })
        .catch(() => {});
      terminalStreamSubIdRef.current = null;
    }
    try {
      await client.request("terminal.close", { terminalId }, { projectId: pid });
    } catch {}
    // The user opened another project meanwhile, and a terminal there.
    if (terminalIdRef.current) return;
    lastTermSeqRef.current = { gen: 0, seq: 0 };
    setTerminalId(null);
    setTerminalChunks([]);
  };

  const handleSendTerminal = async (data: string) => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    // A pane that is being removed still has the function for its own terminal, which may be of the project before.
    if (!pid || !client || !terminalId || terminalId !== terminalIdRef.current) return;
    try {
      await client.request("terminal.input", { terminalId, data }, { projectId: pid });
    } catch (err) {
      setAlert((err as Error).message);
    }
  };

  const handleResizeTerminal = React.useCallback(
    (cols: number, rows: number) => {
      const pid = activeProjectRef.current;
      const client = clientRef.current;
      if (!pid || !client || !terminalId || terminalId !== terminalIdRef.current) return;
      void client.request("terminal.resize", { terminalId, cols, rows }, { projectId: pid }).catch(() => {});
    },
    [terminalId],
  );

  const handleVerifyStore = async () => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    try {
      const res = await client.request("journal.verify", {}, { projectId: pid });
      setNotice(t("notice.storeVerified", { objects: res.objectsVerified, seq: res.sequence }));
    } catch (err) {
      setAlert((err as Error).message);
    }
  };

  const handleDecideObjection = async (
    reviewId: string,
    objectionId: string,
    status: "addressed" | "waived" | "rejected",
    reason: string,
    resolvedByAttempt?: string,
  ) => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    try {
      await client.request(
        "review.objection.decide",
        {
          reviewId,
          objectionId,
          status,
          reason: reason.trim(),
          ...(resolvedByAttempt ? { resolvedByAttempt } : {}),
        },
        { projectId: pid },
      );
      await Promise.all([refreshProjectState(pid), refreshInbox()]);
    } catch (err) {
      setAlert((err as Error).message, pid);
    }
  };

  const handleProbeHarnesses = React.useCallback(() => {
    void clientRef.current
      ?.request("harness.profile.probe", { checkVersion: false })
      .then(res => {
        const map: Record<string, HarnessProbeSummary> = {};
        for (const r of "results" in res ? res.results : []) {
          map[r.profileId] = {
            cliStatus: r.cliStatus,
            authStatus: r.authStatus,
            activeSource: r.activeSource,
            cliVersion: r.cliVersion ?? null,
            credentialGrant: r.credentialGrant,
          };
        }
        setProbeMap(map);
      })
      .catch(() => {});
  }, []);

  // The approvals are shown as the host judges them, so it is asked again when an agent or an approval changes.
  const agentsWithKeys = harnesses.some(h => !h.builtin && h.envRefs.length > 0);
  const grants = hostConfig?.profileCredentialGrants;
  React.useEffect(() => {
    if (viewMode === "settings" && settingsTab === "credentials" && connection === "connected" && agentsWithKeys) {
      handleProbeHarnesses();
    }
  }, [viewMode, settingsTab, connection, agentsWithKeys, harnesses, grants, handleProbeHarnesses]);

  const handleRefreshKeychain = React.useCallback(() => {
    if (clientRef.current) void loadKeychain(clientRef.current).catch(() => {});
  }, [loadKeychain]);

  const handleRefreshDiagnostics = React.useCallback(() => {
    if (clientRef.current) void loadDiagnostics(clientRef.current).catch(() => {});
  }, [loadDiagnostics]);

  const handleUpdateHostConfig = React.useCallback(
    async (patch: HostConfigPatch) => {
      const client = clientRef.current;
      if (!client) return;
      const rev = hostConfigRef.current?.meta.revision;
      const updated = await client.request("host.config.update", {
        patch,
        ...(typeof rev === "number" ? { expectedRevision: rev } : {}),
      });
      applyHostConfig(updated);
    },
    [applyHostConfig],
  );

  const handleUpdateSecurityPolicy = React.useCallback(
    async (patch: HostConfigPatch) => {
      if (!window.adeptDesktop?.updateSecurityPolicy) {
        throw new Error("Security policy elevation requires Desktop IPC or local CLI.");
      }
      const rev = hostConfigRef.current?.meta.revision;
      // This goes over the connection of the main process, so the answer can come after this window has reconnected.
      const { connection } = hostOrder;
      const updated = (await window.adeptDesktop.updateSecurityPolicy(patch, rev)) as HostConfig;
      applyHostConfig(updated, connection);
    },
    [applyHostConfig, hostOrder],
  );

  const handleSetSecret = React.useCallback(
    async (envRef: string, value: string) => {
      if (!window.adeptDesktop?.setSecret) {
        throw new Error("Secret writes require Desktop IPC or local CLI.");
      }
      const res = await window.adeptDesktop.setSecret(envRef, value);
      if (res?.status) showKeychain(res.status);
      else handleRefreshKeychain();
      handleProbeHarnesses();
      handleRefreshDiagnostics();
      return res;
    },
    [handleProbeHarnesses, handleRefreshDiagnostics, handleRefreshKeychain, showKeychain],
  );

  const handleDeleteSecret = React.useCallback(
    async (envRef: string) => {
      if (!window.adeptDesktop?.deleteSecret) {
        throw new Error("Secret deletion requires Desktop IPC or local CLI.");
      }
      const res = await window.adeptDesktop.deleteSecret(envRef);
      if (res?.status) showKeychain(res.status);
      else handleRefreshKeychain();
      handleProbeHarnesses();
      handleRefreshDiagnostics();
      return res;
    },
    [handleProbeHarnesses, handleRefreshDiagnostics, handleRefreshKeychain, showKeychain],
  );

  const handleRunConformance = React.useCallback(
    (profileId: string) => {
      const client = clientRef.current;
      if (!client) return;
      setRunningDiagnosticId(profileId);
      setConformanceErrorByProfile(prev => {
        const next = { ...prev };
        delete next[profileId];
        return next;
      });
      void client
        .request("harness.conformance.run", { profileId })
        .then(res => showDiagnostic(profileId, res.diagnostic))
        .catch(err => {
          const msg = (err as Error).message;
          setConformanceErrorByProfile(prev => ({ ...prev, [profileId]: msg }));
          setAlert(msg);
        })
        .finally(() => setRunningDiagnosticId(cur => (cur === profileId ? null : cur)));
    },
    [setAlert],
  );

  React.useEffect(() => {
    if (viewMode === "settings" && connection === "connected") {
      handleRefreshDiagnostics();
    }
  }, [viewMode, connection, handleRefreshDiagnostics]);

  const handleRunLiveProbe = React.useCallback(
    (profileId: string) => {
      const client = clientRef.current;
      const pid = activeProjectRef.current;
      if (!client || !pid) return;
      setRunningDiagnosticId(profileId);
      void client
        .request("harness.live.probe", { profileId }, { projectId: pid })
        .then(res => {
          if (res.diagnostic) showDiagnostic(profileId, res.diagnostic);
        })
        .catch(err => {
          setAlert(startError(t, err), pid);
          // A probe without an answer is recorded too.
          handleRefreshDiagnostics();
        })
        .finally(() => setRunningDiagnosticId(cur => (cur === profileId ? null : cur)));
    },
    [setAlert, handleRefreshDiagnostics, t],
  );

  const handleResetModelHealth = React.useCallback(
    (profileId: string) => {
      const client = clientRef.current;
      if (!client) return;
      void client
        .request("harness.models.resetHealth", { profileId })
        .then(() => handleLoadModels(profileId, true))
        .catch(err => setAlert((err as Error).message));
    },
    [handleLoadModels, setAlert],
  );

  /**
   * UX-01 (#80): opens a tutorial sample with progress on its card. One at a time; a second click does nothing. Only the
   * host.sample.open result means ready: progress frames just update the stage text. `load` brings it into the window,
   * unless the user opened another project or has a review decision on hold by then (both stay usable while it opens):
   * then the sample is only listed and `load` waits until the user selects it. A held decision is dropped only by the
   * switch itself (subscribeToProject inside `load`), never by the click, since the open may end without a switch.
   */
  const openSample = async (kind: SampleKind, load: (projectId: string) => Promise<void>) => {
    const client = clientRef.current;
    if (!client || sampleOpeningRef.current) return;
    sampleOpeningRef.current = true;
    const progressId = newProgressId();
    setSampleOpening({ kind, progress: null, loading: false, startedAt: Date.now() });
    setAlert("");
    const startedIn = activeProjectRef.current;
    const off = client.onEvent(frame => {
      const progress = parseSampleProgress(frame, progressId);
      if (progress)
        setSampleOpening(prev => (prev && prev.kind === kind && !prev.loading ? { ...prev, progress } : prev));
    });
    try {
      const opened = await client.request("host.sample.open", { kind, progressId });
      off();
      const switchedAway = activeProjectRef.current !== startedIn && activeProjectRef.current !== opened.projectId;
      if (switchedAway || decisionHoldRef.current?.current) {
        pendingSampleLoadsRef.current.set(opened.projectId, load);
        await loadProjectList(client);
        setNoticeBanner({
          projectId: null,
          text: t("welcome.sampleReadyBackground"),
          action: {
            label: t("welcome.sampleOpenNow"),
            testId: "notice-open-sample",
            run: () => {
              setNotice("");
              void selectProject(opened.projectId);
            },
          },
        });
        return;
      }
      pendingSampleLoadsRef.current.delete(opened.projectId);
      setSampleOpening(prev => (prev ? { ...prev, loading: true } : prev));
      await load(opened.projectId);
    } catch (err) {
      setAlert((err as Error).message);
    } finally {
      off();
      sampleOpeningRef.current = false;
      setSampleOpening(null);
    }
  };

  const openGallerySample = (kind: "gallery" | "manuscript") =>
    openSample(kind, async projectId => {
      await subscribeToProject(projectId);
      await refreshProjectState(projectId);
      setRightRailOpen(true);
    });

  const handleOpenOscillatorSample = () =>
    openSample("oscillator", async projectId => {
      await subscribeToProject(projectId);
      await Promise.all([refreshProjectState(projectId), refreshInbox()]);
      const sampleSlice = useAppStore.getState().getSlice(projectId);
      const sampleThreadId = sampleSlice.activeThreadId;
      const sampleThread = sampleSlice.threads.find(th => th.threadId === sampleThreadId);
      const alreadyHasCard = Boolean(
        sampleThread?.items.some(
          it =>
            it.id === "oscillator-sample-card" ||
            it.titleKey === "center.oscillatorSampleTitle" ||
            it.id.startsWith("osc-"),
        ),
      );
      if (!alreadyHasCard) {
        persistThreadItems(projectId, sampleThreadId, prev => [
          ...prev,
          {
            id: "oscillator-sample-card",
            kind: "assistant",
            title: t("center.oscillatorSampleTitle"),
            titleKey: "center.oscillatorSampleTitle",
            body: t("center.oscillatorSampleBody"),
            bodyKey: "center.oscillatorSampleBody",
            tex: String.raw`T_1 = 2\pi\sqrt{\frac{1}{4}} = \pi\text{ s}, \qquad T_2 = 2\pi\sqrt{\frac{1}{9}} = \frac{2\pi}{3}\text{ s}`,
            attemptRefs: ["R1", "R2", "unit-error", "CAL1"],
          },
        ]);
      }
    });

  const [importSignal, beginImport] = React.useState(0);
  const openImport = () => {
    setRightRailOpen(true);
    setInspectorTab("evidence");
    beginImport(n => n + 1);
  };
  const paletteActions: PaletteAction[] = [
    {
      id: "import-data",
      group: "commands",
      label: t("common.importData"),
      run: openImport,
    },
    {
      id: "open-settings",
      group: "commands",
      label: t("palette.openSettings"),
      hint: "Ctrl+,",
      run: () => setViewMode("settings"),
    },
    {
      id: "lang-en",
      group: "commands",
      label: t("palette.switchEn"),
      hint: "EN",
      run: () => setLocale("en"),
    },
    {
      id: "lang-ru",
      group: "commands",
      label: t("palette.switchRu"),
      hint: "RU",
      run: () => setLocale("ru"),
    },
    {
      id: "toggle-theme",
      group: "commands",
      label: t("palette.toggleTheme"),
      hint: theme,
      run: () => setThemeState(th => (th === "dark" ? "light" : "dark")),
    },
    {
      id: "toggle-drawer",
      group: "commands",
      label: t("palette.toggleDrawer"),
      hint: "Ctrl+J",
      run: () => setDrawerOpen(v => !v),
    },
    {
      id: "run-osc",
      group: "commands",
      label: t("composer.sampleOscillatorIsolated"),
      run: () => void handleOpenOscillatorSample(),
    },
    {
      id: "run-checks",
      group: "commands",
      label: t("center.quickChecks"),
      run: () => void handleRunChecks(),
    },
    {
      id: "tab-diff",
      group: "commands",
      label: t("inspector.tabDiff"),
      run: () => {
        setRightRailOpen(true);
        setInspectorTab("diff");
        void refreshWorkspace();
      },
    },
    {
      id: "tab-graph",
      group: "commands",
      label: t("inspector.tabGraph"),
      run: () => {
        setRightRailOpen(true);
        setInspectorTab("graph");
      },
    },
    ...projects.map(p => ({
      id: `proj-${p.projectId}`,
      group: "projects" as const,
      label: formatProjectDisplayName(p.root, projects),
      hint: `seq ${p.sequence}`,
      run: () => void subscribeToProject(p.projectId),
    })),
    ...projectThreads.map(th => ({
      id: `thread-${th.threadId}`,
      group: "threads" as const,
      label: th.title,
      hint: th.triage,
      run: () => {
        const pid = activeProjectRef.current;
        if (!pid) return;
        useAppStore.getState().setActiveThreadId(pid, th.threadId);
        setStreamItems(th.items ?? []);
      },
    })),
    ...((summary?.attempts ?? []) as any[]).map(a => ({
      id: `attempt-${a.id}`,
      group: "attempts" as const,
      label: `${a.id}${a.primaryValue != null ? ` · ${Number(a.primaryValue).toFixed(6)} ${a.primaryUnit ?? ""}` : ""}`,
      hint: a.published ? t("inspector.published") : a.freshness || "",
      run: () => void handleLoadEvidence(a.id),
    })),
    ...workspaceFiles
      .filter(f => f.kind === "file")
      .slice(0, 30)
      .map(f => ({
        id: `file-${f.path}`,
        group: "files" as const,
        label: f.path,
        hint: `${f.sizeBytes ?? 0} B`,
        run: () => {
          const pid = activeProjectRef.current;
          setRightRailOpen(true);
          setInspectorTab("diff");
          if (pid) {
            void clientRef.current
              ?.request("workspace.files.read", { path: f.path }, { projectId: pid })
              .then(setSelectedFile)
              .catch(() => {});
          }
        },
      })),
  ];

  const activeProject = projects.find(p => p.projectId === activeProjectId);
  const projectLabel = activeProject ? formatProjectDisplayName(activeProject.root, projects) : "";
  const activeThreadObj = projectThreads.find(th => th.threadId === activeThreadId);
  const activeThreadTitle = activeThreadObj?.title ?? "";

  const handleCreateThread = () => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    void client
      .request<ResearchThread>("thread.create", { title: t("threads.new") }, { projectId: pid })
      .then(created => {
        const cur = useAppStore.getState().getSlice(pid).threads;
        useAppStore.getState().setProjectThreads(pid, [created, ...cur], created.threadId);
        setStreamItems([]);
      })
      .catch(err => setAlert((err as Error).message));
  };

  return (
    <div className={`shell ${resizingPanel ? "is-resizing" : ""}`}>
      <DecisionHoldLayer
        locale={locale}
        held={heldDecision}
        returnFocusTo={holdReturnFocus}
        onUndo={handleUndoDecision}
        onSendNow={() => void decisionHoldRef.current?.sendNow()}
      />
      <SampleProgressAnnounce locale={locale} opening={sampleOpening} />
      {viewMode === "settings" ? (
        <SettingsView
          locale={locale}
          theme={theme}
          agentLang={agentLang}
          manuscriptLang={manuscriptLang}
          connection={connection}
          harnesses={harnesses}
          probeMap={probeMap}
          modelsByProfile={modelsByProfile}
          diagnosticsByProfile={diagnosticsByProfile}
          hostConfig={hostConfig}
          hostConfigProblem={hostConfigProblem}
          keychainStatus={keychainStatus}
          isDesktop={bootstrapRef.current?.clientKind === "desktop"}
          loadingProfileId={loadingProfileId}
          runningDiagnosticId={runningDiagnosticId}
          conformanceErrorByProfile={conformanceErrorByProfile}
          reviewerHarness={reviewerHarness}
          reviewerModelPin={reviewerModelPin}
          permissionMode={permissionMode}
          activeTab={settingsTab}
          onSelectTab={setSettingsTab}
          onBack={() => setViewMode("workspace")}
          onSetLocale={loc => {
            setLocale(loc);
            void handleUpdateHostConfig({ languages: { ui: loc } }).catch(() => {});
          }}
          onSetAgentLang={loc => {
            setAgentLang(loc);
            void handleUpdateHostConfig({ languages: { agent: loc } }).catch(() => {});
          }}
          onSetManuscriptLang={loc => {
            setManuscriptLang(loc);
            void handleUpdateHostConfig({ languages: { manuscript: loc } }).catch(() => {});
          }}
          onToggleTheme={() => setThemeState(th => (th === "dark" ? "light" : "dark"))}
          approvalNotices={noticeSwitch}
          onProbeHarnesses={handleProbeHarnesses}
          onLoadModels={id => handleLoadModels(id, true)}
          onResetModelHealth={handleResetModelHealth}
          onRunConformance={handleRunConformance}
          onRunLiveProbe={handleRunLiveProbe}
          onUpdateHostConfig={handleUpdateHostConfig}
          onUpdateSecurityPolicy={handleUpdateSecurityPolicy}
          onSetSecret={handleSetSecret}
          onDeleteSecret={handleDeleteSecret}
          onRefreshKeychain={handleRefreshKeychain}
          onOpenCustomAcpModal={() => {
            setEditingAcpProfile(null);
            setCustomAcpModalOpen(true);
          }}
          onEditCustomAcp={prof => {
            setEditingAcpProfile(prof);
            setCustomAcpModalOpen(true);
          }}
          onRevokeGrant={profileId => {
            // The host tells every window the new settings, this one too.
            void clientRef.current
              ?.request("harness.profile.revokeGrant", { profileId })
              .catch(err => setAlert((err as Error).message));
          }}
          onRemoveCustomAcp={profileId => {
            const client = clientRef.current;
            if (!client) return;
            void client
              .request("harness.profile.remove", { profileId })
              .then(() => loadAgents(client))
              .catch(err => setAlert((err as Error).message));
          }}
          onSelectReviewerHarness={id => {
            setReviewerHarness(id);
            void handleUpdateHostConfig({ reviewerHarness: id }).catch(err => setAlert((err as Error).message));
          }}
          onChangeReviewerModelPin={pin => {
            setReviewerModelPin(pin);
            void handleUpdateHostConfig({ reviewerModelPin: pin.trim() || null }).catch(() => {});
          }}
          onResetPanelSizes={resetAllPanels}
        />
      ) : (
        <>
          <TopBar
            locale={locale}
            connection={connection}
            projectName={projectLabel}
            threadTitle={activeThreadTitle}
            sequence={summary?.sequence ?? null}
            leftRailOpen={leftRailOpen}
            rightRailOpen={rightRailOpen}
            compactMode={isNarrow}
            pendingApprovalCount={pendingApprovalCount}
            onToggleLeftRail={() => {
              setLeftRailOpen(v => {
                const next = !v;
                if (next && isNarrow) {
                  setRightRailOpen(false);
                  setDrawerOpen(false);
                }
                return next;
              });
            }}
            onToggleRightRail={() => {
              setRightRailOpen(v => {
                const next = !v;
                if (next && isNarrow) {
                  setLeftRailOpen(false);
                  setDrawerOpen(false);
                }
                return next;
              });
            }}
            onOpenPalette={() => setPaletteOpen(true)}
          />

          {alertBanner && (!alertBanner.projectId || alertBanner.projectId === activeProjectId) && (
            <div role="alert" className="banner alert" style={{ margin: "6px 12px 0" }}>
              <span>{alertBanner.text}</span>
              <button
                type="button"
                className="ghost"
                aria-label={t("a11y.dismiss")}
                title={t("a11y.dismiss")}
                onClick={() => setAlert("")}
              >
                ×
              </button>
            </div>
          )}
          {connectionError && (
            <div role="status" className="banner warn" style={{ margin: "6px 12px 0" }}>
              {t("status.reconnecting")} · {connectionError}
            </div>
          )}
          {outboxStorage.mode === "memory" && (
            <div
              role="status"
              className="banner warn"
              style={{ margin: "6px 12px 0" }}
              data-testid="outbox-memory-warning"
            >
              {t("outbox.memoryOnly", { reason: outboxStorage.reason })}
            </div>
          )}
          {restoreReport?.at &&
            restoreReport.skipped.length > 0 &&
            dismissedRestoreAt !== restoreReport.at &&
            (() => {
              const at = restoreReport.at;
              return (
                <div
                  role="status"
                  className="banner warn"
                  style={{ margin: "6px 12px 0", alignItems: "flex-start" }}
                  data-testid="restore-notice"
                >
                  <div>
                    <div>{t("restore.title")}</div>
                    <ul style={{ margin: "4px 0", paddingLeft: 18 }}>
                      {restoreReport.skipped.map(s => (
                        <li key={s.projectId} title={s.root} data-testid="restore-notice-item">
                          <span className="mono">{formatRootName(s.root)}</span> — {restoreSkipReason(s)}
                        </li>
                      ))}
                    </ul>
                    <div className="muted">{t("restore.hint")}</div>
                  </div>
                  <button
                    type="button"
                    className="ghost"
                    aria-label={t("restore.dismiss")}
                    title={t("restore.dismiss")}
                    onClick={() => dismissRestoreNotice(at)}
                    data-testid="restore-notice-dismiss"
                  >
                    ×
                  </button>
                </div>
              );
            })()}
          {registryError && (
            <div role="status" className="banner warn" style={{ margin: "6px 12px 0" }} data-testid="registry-error">
              {t("restore.registryError", { error: registryError })}
            </div>
          )}
          {noticeBanner && (!noticeBanner.projectId || noticeBanner.projectId === activeProjectId) && (
            <div role="status" className="banner status" style={{ margin: "6px 12px 0" }}>
              <span>{noticeBanner.text}</span>
              {noticeBanner.action && (
                <button type="button" onClick={noticeBanner.action.run} data-testid={noticeBanner.action.testId}>
                  {noticeBanner.action.label}
                </button>
              )}
              <button
                type="button"
                className="ghost"
                aria-label={t("a11y.dismiss")}
                title={t("a11y.dismiss")}
                onClick={() => setNotice("")}
              >
                ×
              </button>
            </div>
          )}

          <DeskProvider
            paperTask={paperTask}
            clearPaperTask={() => setPaperTask(null)}
            key={activeProjectId}
            pid={activeProjectId}
            tid={activeThreadId}
            locale={locale}
            projects={projects}
            client={clientRef.current}
            manager={selectionRef.current}
            restore={deskRestore}
            historyBack={handleNavBack}
            historyForward={handleNavForward}
            onHistoryChange={() => setNavVersion(v => v + 1)}
            epoch={scienceEpoch}
            openAttempt={id => void handleLoadEvidence(id)}
            railOpen={rightRailOpen}
            setRailOpen={setRightRailOpen}
            back={tid => {
              const th = projectThreads.find(x => x.threadId === tid);
              if (th && tid !== activeThreadId) {
                useAppStore.getState().setActiveThreadId(activeProjectId, tid);
                setStreamItems(th.items);
              }
            }}
            openGallery={(kind: "gallery" | "manuscript" = "gallery") => openGallerySample(kind)}
          >
            <div className="workspace-body">
              {((leftRailOpen && leftIsOverlay) || (rightRailOpen && rightIsOverlay)) && (
                <div
                  className="pane-overlay-backdrop"
                  onClick={() => {
                    if (leftIsOverlay) setLeftRailOpen(false);
                    if (rightIsOverlay) setRightRailOpen(false);
                  }}
                />
              )}

              {leftRailOpen && (
                <>
                  <LeftRail
                    locale={locale}
                    theme={theme}
                    width={panelSizes.left}
                    isOverlay={leftIsOverlay}
                    isFullscreen={isNarrow}
                    projects={projects}
                    activeProjectId={activeProjectId}
                    threads={projectThreads}
                    activeThreadId={activeThreadId}
                    undoArchived={undoArchived}
                    inbox={inbox}
                    outbox={outbox}
                    pendingPlans={(activeSlice?.plans ?? []).filter(pl => pl.status === "pending")}
                    connected={connection === "connected"}
                    lastSyncedAt={lastSyncedAt}
                    onRetryOutbox={entry => void submitReview(entry, true)}
                    onSelectProject={pid => {
                      void selectProject(pid);
                      if (leftIsOverlay) setLeftRailOpen(false);
                    }}
                    onOpenProject={() => void handleOpenProject()}
                    onCloseProject={pid => void handleCloseProject(pid)}
                    onSelectThread={tid => {
                      const pid = activeProjectRef.current;
                      if (!pid) return;
                      useAppStore.getState().setActiveThreadId(pid, tid);
                      const found = projectThreads.find(x => x.threadId === tid);
                      setStreamItems(found?.items ?? []);
                      if (leftIsOverlay) setLeftRailOpen(false);
                    }}
                    onCreateThread={handleCreateThread}
                    onSetThreadTriage={(tid, triage) => {
                      const pid = activeProjectRef.current;
                      const client = clientRef.current;
                      if (!pid || !client) return;
                      void client
                        .request<ResearchThread>("thread.update", { threadId: tid, triage }, { projectId: pid })
                        .then(updated => replaceThread(pid, updated))
                        .catch(err => setAlert((err as Error).message));
                    }}
                    onArchiveThread={tid => {
                      const pid = activeProjectRef.current;
                      const client = clientRef.current;
                      if (!pid || !client) return;
                      const prevTh = projectThreads.find(x => x.threadId === tid);
                      void client
                        .request("thread.archive", { threadId: tid }, { projectId: pid })
                        .then(() => {
                          sessionRegistryRef.current.deleteByThread(pid, tid);
                          setActiveTurnsByThread(sessionRegistryRef.current.snapshotActiveTurns());
                          const next = useAppStore
                            .getState()
                            .getSlice(pid)
                            .threads.filter(x => x.threadId !== tid);
                          useAppStore.getState().setProjectThreads(pid, next);
                          if (prevTh) {
                            useAppStore.getState().setUndoArchived(pid, {
                              threadId: tid,
                              title: prevTh.title,
                              prevTriage: prevTh.triage,
                            });
                            if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current);
                            undoTimerRef.current = window.setTimeout(() => {
                              useAppStore.getState().setUndoArchived(pid, null);
                            }, 5000);
                          }
                          if (activeThreadId === tid) {
                            setStreamItems(next[0]?.items ?? []);
                          }
                        })
                        .catch(err => setAlert((err as Error).message));
                    }}
                    onUndoArchive={() => {
                      const pid = activeProjectRef.current;
                      const client = clientRef.current;
                      if (!pid || !client || !undoArchived) return;
                      restoreThread(pid, undoArchived);
                    }}
                    approvalBusy={approvalBusy}
                    onDecideApproval={decideApproval}
                    onInspectInboxItem={item => {
                      const targetTab = item.targetTab ?? (item.kind === "objection" ? "graph" : "evidence");
                      const go = async () => {
                        if (item.projectId !== activeProjectRef.current) {
                          await subscribeToProject(item.projectId);
                        }
                        if (item.kind === "plan") {
                          if (item.targetThreadId) showThread(item.projectId, item.targetThreadId);
                          return;
                        }
                        setRightRailOpen(true);
                        setInspectorTab(targetTab);
                        if (item.kind === "manuscript") setPaperTask(item);
                        if (item.targetAttemptId) {
                          setSelectedAttemptId(item.targetAttemptId);
                          if (targetTab === "evidence") {
                            await handleLoadEvidence(item.targetAttemptId);
                          }
                        }
                      };
                      void go();
                      if (leftIsOverlay) setLeftRailOpen(false);
                    }}
                    onOpenSettings={() => setViewMode("settings")}
                    onSetLocale={setLocale}
                    onToggleTheme={() => setThemeState(th => (th === "dark" ? "light" : "dark"))}
                    onCloseOverlay={() => setLeftRailOpen(false)}
                  />
                  {!leftIsOverlay && (
                    <div
                      className={`resize-handle-v ${resizingPanel === "left" ? "active" : ""}`}
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={t("resize.leftRail")}
                      aria-valuenow={panelSizes.left}
                      tabIndex={0}
                      title={t("resize.leftRail")}
                      data-testid="resize-left-rail"
                      onMouseDown={e => startPanelDrag("left", e)}
                      onDoubleClick={() => resetPanel("left")}
                      onKeyDown={e => {
                        if (e.key === "ArrowRight") {
                          e.preventDefault();
                          nudgePanel("left", 16);
                        } else if (e.key === "ArrowLeft") {
                          e.preventDefault();
                          nudgePanel("left", -16);
                        }
                      }}
                    />
                  )}
                </>
              )}

              <Desk>
                <CenterStage
                  openImport={openImport}
                  locale={locale}
                  projects={projects}
                  recentProjects={recentProjects}
                  activeProjectId={activeProjectId}
                  harnesses={harnesses}
                  probeMap={probeMap}
                  modelsByProfile={modelsByProfile}
                  loadingProfileId={loadingProfileId}
                  selectedHarness={selectedHarness}
                  reviewerHarness={reviewerHarness}
                  modelPin={modelPin}
                  reasoning={reasoning}
                  speed={speed}
                  mode={mode}
                  permissionMode={permissionMode}
                  maxPermissionCeiling={composerCeiling(composerPermission)}
                  planGatePolicyEnabled={hostConfig?.requirePlanGateForMutating !== false}
                  agreePlanFirst={agreePlanFirst}
                  onToggleAgreePlanFirst={setAgreePlanFirst}
                  prompt={prompt}
                  draftStash={draftStash}
                  promptHistory={promptHistory}
                  attempts={(summary?.attempts ?? []).map((a: any) => ({
                    id: a.id,
                    status: a.status,
                    published: a.published,
                    freshness: a.freshness,
                    review: a.review,
                  }))}
                  bindingId={summary?.bindingId ?? "oscillator.period"}
                  workspaceFiles={workspaceFiles}
                  searchOpen={threadSearchOpen}
                  searchQuery={threadSearchQuery}
                  sendingTurn={Boolean(
                    activeProjectId &&
                    activeThreadId &&
                    activeTurnsByThread[makeThreadKey(activeProjectId, activeThreadId)],
                  )}
                  busy={busy}
                  sampleOpening={sampleOpening}
                  connected={connection === "connected"}
                  openModelPickerSeq={openModelPickerSeq}
                  items={streamItems}
                  approvals={activeThreadApprovals}
                  approvalBusy={activeApprovalBusy}
                  onDecideApproval={(approvalId, decision) => {
                    if (activeProjectId) decideApproval(activeProjectId, approvalId, decision);
                  }}
                  onSelectProject={pid => void selectProject(pid)}
                  onOpenProject={() => void handleOpenProject()}
                  onOpenRecent={entry => void handleOpenRecent(entry)}
                  onCreateThread={handleCreateThread}
                  onOpenSampleProject={() => void handleOpenOscillatorSample()}
                  onLoadModels={handleLoadModels}
                  onSelectModel={(harnessId, pin) => {
                    setSelectedHarness(harnessId);
                    setModelPin(pin);
                  }}
                  onSelectReviewerHarness={setReviewerHarness}
                  onChangeReasoning={r => {
                    setReasoning(r);
                    try {
                      window.localStorage.setItem("adept.reasoning", r);
                    } catch {}
                  }}
                  onChangeSpeed={s => {
                    setSpeed(s);
                    try {
                      window.localStorage.setItem("adept.speed", s);
                    } catch {}
                  }}
                  onChangeMode={setMode}
                  onChangePermissionMode={p => setComposerPermission(prev => withChoice(prev, p))}
                  onChangePrompt={setPrompt}
                  onStashDraft={() => {
                    const pid = activeProjectRef.current;
                    if (!pid || !prompt.trim()) return;
                    useAppStore.getState().stashDraft(pid, prompt);
                    setPrompt("");
                  }}
                  onRestoreDraft={idx => {
                    const pid = activeProjectRef.current;
                    if (!pid) return;
                    const d = useAppStore.getState().popDraft(pid, idx);
                    if (d) setPrompt(d);
                  }}
                  onChangeSearchQuery={setThreadSearchQuery}
                  onCloseSearch={() => {
                    setThreadSearchOpen(false);
                    setThreadSearchQuery("");
                  }}
                  onSendTurn={() => {
                    const pid = activeProjectRef.current;
                    if (pid && prompt.trim()) useAppStore.getState().pushPromptHistory(pid, prompt);
                    void handleSendTurn();
                  }}
                  onQueueTurn={() => {
                    const pid = activeProjectRef.current;
                    const client = clientRef.current;
                    const sid = resolveActiveThreadSessionId();
                    if (!pid || !client || !sid || !prompt.trim()) return;
                    const text = prompt.trim();
                    useAppStore.getState().pushPromptHistory(pid, text);
                    setPrompt("");
                    void client
                      .request("harness.turn.queue", { sessionId: sid, prompt: text, mode }, { projectId: pid })
                      .catch(err => setAlert((err as Error).message, pid));
                  }}
                  onSteerTurn={() => {
                    const pid = activeProjectRef.current;
                    const client = clientRef.current;
                    const sid = resolveActiveThreadSessionId();
                    if (!pid || !client || !sid || !prompt.trim()) return;
                    const text = prompt.trim();
                    useAppStore.getState().pushPromptHistory(pid, text);
                    setPrompt("");
                    void client
                      .request("harness.turn.steer", { sessionId: sid, prompt: text, mode }, { projectId: pid })
                      .catch(err => setAlert((err as Error).message, pid));
                  }}
                  onCancelTurn={() => void handleCancelTurn()}
                  onRetryTurn={ctx => void handleRetryTurn(ctx)}
                  onSwitchModel={() => setOpenModelPickerSeq(s => s + 1)}
                  onApprovePlan={planId => {
                    const pid = activeProjectRef.current;
                    const client = clientRef.current;
                    if (!pid || !client) return;
                    const planCard = streamItems.find(it => it.plan?.planId === planId);
                    const planObj = planCard?.plan;
                    const originalPrompt =
                      planCard?.retryContext?.prompt || (planObj ? `Execute approved plan: ${planObj.title}` : "");
                    void (async () => {
                      try {
                        const slice = useAppStore.getState().getSlice(pid);
                        const tid = slice.activeThreadId ?? slice.threads[0]?.threadId ?? "";
                        const conflict = () => new Error(t("plan.sessionConflict"));
                        if (!tid || !planObj || planObj.threadId !== tid || planObj.projectId !== pid) throw conflict();
                        // A renderer restart clears the local registry, but the host may still own the original transport.
                        const { sessions } = await client.request<{
                          sessions: Array<{
                            sessionId: string;
                            profileId: string;
                            model: string | null;
                            permissionMode: PermissionMode;
                            live: boolean;
                            activeTurnId: string | null;
                          }>;
                        }>("harness.session.list", {}, { projectId: pid });
                        const source = sessions.find(session => session.sessionId === planObj.sessionId);
                        if (
                          !source ||
                          source.profileId !== selectedHarness ||
                          source.model !== (modelPin || null) ||
                          source.permissionMode !== permissionMode ||
                          source.activeTurnId
                        )
                          throw conflict();
                        const sid = source.live
                          ? source.sessionId
                          : (
                              await client.request<{ sessionId: string }>(
                                "harness.session.start",
                                {
                                  profileId: source.profileId,
                                  model: source.model,
                                  permissionMode,
                                  allowUnverifiedAuth: true,
                                },
                                { projectId: pid },
                              )
                            ).sessionId;
                        const stillHere = () =>
                          activeProjectRef.current === pid &&
                          (useAppStore.getState().getSlice(pid).activeThreadId ?? slice.threads[0]?.threadId) === tid;
                        if (!stillHere()) throw conflict();
                        const approved = await client.request(
                          "harness.plan.approve",
                          {
                            planId,
                            ...(sid ? { sessionId: sid } : {}),
                            ...(planObj?.revision !== undefined ? { expectedRevision: planObj.revision } : {}),
                            ...(planObj?.planDigest ? { expectedDigest: planObj.planDigest } : {}),
                          },
                          { projectId: pid },
                        );
                        const approvedSessionId = approved.approvalScope?.sessionId;
                        if (!approvedSessionId || approvedSessionId !== sid || !stillHere()) throw conflict();
                        sessionRegistryRef.current.setSession(
                          makeSessionKey(pid, tid, selectedHarness, modelPin, permissionMode),
                          approvedSessionId,
                        );
                        updatePlanCard(pid, planId, card => ({ ...card, plan: { ...approved, status: "executing" } }));
                        await executeTurn({
                          userText: approved.taskPrompt || originalPrompt,
                          effectiveMode: "research",
                          clearDraft: false,
                          mutating: true,
                          taskId: approved.taskId,
                          approvedSessionId,
                          approvedPlanId: approved.planId,
                          approvedPlanRevision: approved.revision,
                          approvedPlanDigest: approved.planDigest,
                        });
                        const latestPlans = await client
                          .request("harness.plan.list", {}, { projectId: pid })
                          .catch(() => null);
                        const finalPlan = latestPlans?.plans?.find(pl => pl.planId === planId) ?? approved;
                        if (!stillHere()) return;
                        updatePlanCard(pid, planId, card => ({ ...card, plan: finalPlan }));
                      } catch (err) {
                        setAlert((err as Error).message, pid);
                        updatePlanCard(pid, planId, (card, plan) => ({
                          ...card,
                          plan: { ...plan, status: "aborted" },
                        }));
                      }
                    })();
                  }}
                  onRejectPlan={planId => {
                    const pid = activeProjectRef.current;
                    const client = clientRef.current;
                    if (!pid || !client) return;
                    void client
                      .request("harness.plan.reject", { planId }, { projectId: pid })
                      .then(updated => {
                        updatePlanCard(pid, planId, card => ({ ...card, plan: updated }));
                        void refreshInbox();
                      })
                      .catch(err => setAlert((err as Error).message));
                  }}
                  onRevisePlan={(planId, steps, summary) => {
                    const pid = activeProjectRef.current;
                    const client = clientRef.current;
                    if (!pid || !client) return;
                    void client
                      .request(
                        "harness.plan.revise",
                        { planId, steps, ...(summary ? { summary } : {}) },
                        { projectId: pid },
                      )
                      .then(updated => {
                        updatePlanCard(pid, planId, card => ({ ...card, title: updated.title, plan: updated }));
                        void refreshInbox();
                      })
                      .catch(err => setAlert((err as Error).message, pid));
                  }}
                  onQuickOscillator={() => void handleOpenOscillatorSample()}
                  onQuickChecks={() => void handleRunChecks()}
                  onQuickCrossReview={() => void handleOpenCrossReviewModal()}
                  onVerifyStore={() => void handleVerifyStore()}
                  onOpenEvidence={id => {
                    setRightRailOpen(true);
                    void handleLoadEvidence(id);
                  }}
                />
              </Desk>
              {rightRailOpen && (
                <>
                  {!rightIsOverlay && (
                    <div
                      className={`resize-handle-v ${resizingPanel === "right" ? "active" : ""}`}
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={t("resize.rightRail")}
                      aria-valuenow={panelSizes.right}
                      tabIndex={0}
                      title={t("resize.rightRail")}
                      data-testid="resize-right-rail"
                      onMouseDown={e => startPanelDrag("right", e)}
                      onDoubleClick={() => resetPanel("right")}
                      onKeyDown={e => {
                        if (e.key === "ArrowLeft") {
                          e.preventDefault();
                          nudgePanel("right", 16);
                        } else if (e.key === "ArrowRight") {
                          e.preventDefault();
                          nudgePanel("right", -16);
                        }
                      }}
                    />
                  )}
                  <RightInspector
                    scienceEpoch={scienceEpoch}
                    dataClient={clientRef.current}
                    importSignal={importSignal}
                    dataProject={activeProjectId}
                    locale={locale}
                    width={panelSizes.right}
                    isOverlay={rightIsOverlay}
                    isFullscreen={isNarrow}
                    onCloseOverlay={() => setRightRailOpen(false)}
                    tab={inspectorTab}
                    onSelectTab={handleSelectInspectorTab}
                    canNavBack={navVersion >= 0 && selectionRef.current.canBack()}
                    canNavForward={navVersion >= 0 && selectionRef.current.canForward()}
                    onNavBack={handleNavBack}
                    onNavForward={handleNavForward}
                    scrollRef={inspectorScrollRef}
                    onScrollInspector={scrollTop => {
                      selectionRef.current.updateCurrent({ scrollPosition: scrollTop });
                    }}
                    selectedAttemptId={selectedAttemptId}
                    compareLeftId={compareLeftId}
                    compareRightId={compareRightId}
                    compareMode={compareMode}
                    leftEvidence={leftEvidence}
                    rightEvidence={rightEvidence}
                    onChangeCompareLeft={id => {
                      setCompareLeftId(id);
                      selectionRef.current.updateCurrent({
                        compare: { leftAttemptId: id, rightAttemptId: compareRightId, mode: compareMode },
                      });
                    }}
                    onChangeCompareRight={id => {
                      setCompareRightId(id);
                      selectionRef.current.updateCurrent({
                        compare: { leftAttemptId: compareLeftId, rightAttemptId: id, mode: compareMode },
                      });
                    }}
                    onChangeCompareMode={m => {
                      setCompareMode(m);
                      selectionRef.current.updateCurrent({
                        compare: { leftAttemptId: compareLeftId, rightAttemptId: compareRightId, mode: m },
                      });
                    }}
                    graphViewport={
                      activeProjectId
                        ? selectionRef.current.getGraphViewport(activeProjectId, selectedAttemptId || "root")
                        : undefined
                    }
                    onGraphViewportChange={vp => {
                      if (activeProjectId) {
                        selectionRef.current.setGraphViewport(activeProjectId, selectedAttemptId || "root", vp);
                      }
                    }}
                    graphView={graphView}
                    onGraphView={view => {
                      setGraphView(view);
                      const navigation = selectionRef.current;
                      const current = navigation.getCurrent();
                      if (current && current.projectId === activeProjectId) {
                        navigation.select({
                          ...current,
                          inspectorTab: "graph",
                          graphView: view,
                          graphDepth,
                          graphFullscreen,
                          focusedNodeId: graphFocusedNodeId,
                          scrollPosition: inspectorScrollRef.current?.scrollTop ?? 0,
                        });
                        navigation.saveToStorage();
                        setNavVersion(v => v + 1);
                      }
                    }}
                    graphDepth={graphDepth}
                    onChangeGraphDepth={d => {
                      setGraphDepth(d);
                      selectionRef.current.updateCurrent({ graphDepth: d });
                    }}
                    graphFullscreen={graphFullscreen}
                    onChangeGraphFullscreen={fs => {
                      setGraphFullscreen(fs);
                      selectionRef.current.updateCurrent({ graphFullscreen: fs });
                    }}
                    graphFocusedNodeId={graphFocusedNodeId}
                    onChangeGraphFocusedNodeId={id => {
                      setGraphFocusedNodeId(id);
                      selectionRef.current.updateCurrent({ focusedNodeId: id });
                    }}
                    onSelectAttemptFromGraph={handleSelectAttemptFromGraph}
                    onOpenReviewModal={attemptId => {
                      setSelectedAttemptId(attemptId);
                      void handleOpenCrossReviewModal(attemptId);
                    }}
                    reviewConflict={reviewConflict}
                    onDismissConflict={() => setReviewConflict(null)}
                    onRefreshState={() => {
                      if (activeProjectRef.current) void refreshProjectState(activeProjectRef.current);
                    }}
                    summary={summary}
                    graph={graph}
                    comparison={comparison}
                    evidence={evidence}
                    filter={filter}
                    onChangeFilter={v => {
                      setFilter(v);
                      selectionRef.current.updateCurrent({ filter: v });
                    }}
                    reasons={reasons}
                    onChangeReason={(id, val) => setReasons(prev => ({ ...prev, [id]: val }))}
                    busy={busy}
                    connected={connection === "connected"}
                    outbox={outbox}
                    onDecideReview={handleDecideReview}
                    heldDecision={heldDecision}
                    onRetryOutbox={entry => void submitReview(entry, true)}
                    onLoadEvidence={id => void handleLoadEvidence(id)}
                    onDecideObjection={(revId, objId, status, reason, resolvedByAttempt) =>
                      void handleDecideObjection(revId, objId, status, reason, resolvedByAttempt)
                    }
                    workspaceFiles={workspaceFiles}
                    selectedFile={selectedFile}
                    onReadFile={rel => {
                      const pid = activeProjectRef.current;
                      if (!pid) return;
                      void clientRef.current
                        ?.request("workspace.files.read", { path: rel }, { projectId: pid })
                        .then(setSelectedFile)
                        .catch(err => setAlert((err as Error).message, pid));
                    }}
                    gitStatus={gitStatus}
                    diffResult={diffResult}
                    notebook={notebook}
                    onRefreshWorkspace={() => void refreshWorkspace()}
                    onInsertDiffComment={(filePath, lineNum, lineText, meta) => {
                      const tag = meta ? ` (${meta.revision}, ${meta.side} L${lineNum})` : ` L${lineNum}`;
                      const snippet = `<file path="${filePath}"/>${tag}: \`${lineText.trim().slice(0, 80)}\`\n`;
                      setPrompt(prev => (prev ? `${prev}\n${snippet}` : snippet));
                    }}
                  />
                </>
              )}
            </div>
          </DeskProvider>
          <BottomDrawer
            locale={locale}
            theme={theme}
            open={drawerOpen}
            height={panelSizes.bottom}
            isOverlay={isShortViewport}
            resizing={resizingPanel === "bottom"}
            tab={drawerTab}
            onToggleOpen={() => {
              setDrawerOpen(v => {
                const next = !v;
                if (next && isNarrow) {
                  setLeftRailOpen(false);
                  setRightRailOpen(false);
                }
                return next;
              });
            }}
            onSelectTab={setDrawerTab}
            onStartResize={e => startPanelDrag("bottom", e)}
            onNudgeHeight={delta => nudgePanel("bottom", delta)}
            onResetHeight={() => resetPanel("bottom")}
            terminalId={terminalId}
            terminalChunks={terminalChunks}
            terminalOutput={terminalOutput}
            onOpenTerminal={() => void handleOpenTerminal()}
            onCloseTerminal={() => void handleCloseTerminal()}
            onSendTerminal={cmd => void handleSendTerminal(cmd)}
            onResizeTerminal={handleResizeTerminal}
            wireRecords={wireRecords}
            streamOutput={streamOutput}
            logState={logState}
            showBenchControls={Boolean(bootstrapRef.current?.probeMode)}
            onRunLoad={() => {
              const pid = activeProjectRef.current;
              if (!pid) return;
              void clientRef.current?.request("jobs.load", { count: 100000, delay: 10 }, { projectId: pid });
            }}
            onCancelLoad={() => {
              const pid = activeProjectRef.current;
              if (!pid || !logState.job?.id) return;
              void clientRef.current?.request("jobs.cancel", { jobId: logState.job.id }, { projectId: pid });
            }}
          />
        </>
      )}

      <ReviewDispatchModal
        locale={locale}
        open={reviewModalOpen}
        projectName={projectLabel}
        preview={reviewPreview}
        loadingPreview={loadingReviewPreview}
        harnesses={harnesses}
        probeMap={probeMap}
        modelsByProfile={modelsByProfile}
        reviewerHarness={reviewerHarness}
        reviewerModelPin={reviewerModelPin}
        busy={busy}
        onChangeReviewerHarness={id => {
          setReviewerHarness(id);
          void handleUpdateHostConfig({ reviewerHarness: id }).catch(() => {});
        }}
        onChangeReviewerModelPin={pin => {
          setReviewerModelPin(pin);
          void handleUpdateHostConfig({ reviewerModelPin: pin.trim() || null }).catch(() => {});
        }}
        onLoadModels={id => handleLoadModels(id, false)}
        onConfirm={() => void handleConfirmCrossReview()}
        onClose={() => setReviewModalOpen(false)}
      />

      <CommandPalette
        locale={locale}
        open={paletteOpen}
        actions={paletteActions}
        onClose={() => setPaletteOpen(false)}
      />

      <CustomAcpModal
        locale={locale}
        open={customAcpModalOpen}
        editingProfile={editingAcpProfile}
        onClose={() => {
          setCustomAcpModalOpen(false);
          setEditingAcpProfile(null);
        }}
        onSubmit={async profile => {
          const client = clientRef.current;
          if (!client) return;
          await client.request("harness.profile.register", {
            profile: {
              ...profile,
              transport: "acp",
              builtin: false,
              envRefs: [],
              tier: "experimental",
            },
          });
          await loadAgents(client);
          setEditingAcpProfile(null);
        }}
      />
    </div>
  );
}
