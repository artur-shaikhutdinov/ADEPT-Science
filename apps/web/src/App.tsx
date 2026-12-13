import React from "react";
import type {
  ApprovalDecision,
  ClientOutboxEntry,
  ComparisonReport,
  Decision,
  GraphSnapshot,
  HarnessModelsResult,
  HarnessProfile,
  InboxItem,
  PermissionMode,
  ProposedPlan,
  Receipt,
  ResearchThread,
  ThreadTriageBucket,
  WorkspaceDiffResult,
  WorkspaceFileEntry,
  WorkspaceGitStatus,
} from "../../../packages/contracts/src/browser.ts";
import { resolveBootstrap, type BootstrapConfig } from "./bootstrap.ts";
import { translate, type Locale } from "./i18n/index.ts";
import { clearOutboxEntry, listOutboxEntries, saveOutboxEntry } from "./store/outbox.ts";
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
  ThreadSessionRegistry,
  makeSessionKey,
  makeThreadKey,
  type ActiveTurnRecord,
} from "./lib/sessionRegistry.ts";
import { RightInspector, type InspectorTab } from "./components/RightInspector.tsx";
import { SettingsView } from "./components/SettingsView.tsx";
import { TopBar } from "./components/TopBar.tsx";
import { LayerStackProvider, LAYER_PRIORITY, useLayer } from "./hooks/useLayerStack.ts";
import { useDraftPersistence } from "./hooks/useDraftPersistence.ts";
import { useResizablePanels } from "./hooks/useResizablePanels.ts";
import { matchShortcut } from "./lib/shortcuts.ts";

const TERMINAL_CONFLICT_CODES = new Set([
  "REVIEW_CONFLICT",
  "CANDIDATE_INELIGIBLE",
  "REQUEST_ID_REUSED",
  "INVALID_REQUEST",
  "PROJECT_MISMATCH",
]);

function readSaved<T extends string>(key: string, fallback: T): T {
  try {
    const v = window.localStorage.getItem(key);
    return (v as T) || fallback;
  } catch {
    return fallback;
  }
}

function formatReceiptNotice(locale: Locale, r: Receipt): string {
  return translate(locale, "inspector.receiptLine", {
    candidate: r.candidate,
    decision: r.decision.toLowerCase(),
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
  const [alertBanner, setAlertBanner] = React.useState<{ projectId: string | null; text: string } | null>(null);
  const [noticeBanner, setNoticeBanner] = React.useState<{ projectId: string | null; text: string } | null>(null);
  const [busy, setBusy] = React.useState(false);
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
  const [activeProjectId, setActiveProjectId] = React.useState<string | null>(null);
  const [summary, setSummary] = React.useState<any>(null);
  const [graph, setGraph] = React.useState<GraphSnapshot | null>(null);
  const [comparison, setComparison] = React.useState<ComparisonReport | null>(null);
  const [evidence, setEvidence] = React.useState<any>(null);
  const [notebook, setNotebook] = React.useState<any[]>([]);
  const [inbox, setInbox] = React.useState<InboxItem[]>([]);
  const [outbox, setOutbox] = React.useState<ClientOutboxEntry[]>([]);

  const [harnesses, setHarnesses] = React.useState<HarnessProfile[]>([]);
  const [probeMap, setProbeMap] = React.useState<Record<string, { cliStatus: string; authStatus: string }>>({});
  const [modelsByProfile, setModelsByProfile] = React.useState<Record<string, HarnessModelsResult>>({});
  const [loadingProfileId, setLoadingProfileId] = React.useState<string | null>(null);
  const [selectedHarness, setSelectedHarness] = React.useState("codex");
  const [reviewerHarness, setReviewerHarness] = React.useState("kimi");
  const [modelPin, setModelPin] = React.useState("");
  const [reasoning, setReasoning] = React.useState<ReasoningEffort>(() =>
    readSaved("adept.reasoning", "medium"),
  );
  const [speed, setSpeed] = React.useState<SpeedMode>(() => readSaved("adept.speed", "standard"));
  const [mode, setMode] = React.useState<ComposerMode>("research");
  const [permissionMode, setPermissionMode] = React.useState<PermissionMode>("supervised");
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

  useDraftPersistence(activeProjectId, activeThreadId, prompt, setPrompt);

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
  const sessionRegistryRef = React.useRef<ThreadSessionRegistry>(new ThreadSessionRegistry());
  const pendingTurnStartRef = React.useRef<number>(0);
  const harnessesRef = React.useRef<HarnessProfile[]>([]);
  const terminalIdRef = React.useRef<string | null>(null);
  const terminalSubIdRef = React.useRef<string | null>(null);
  const terminalStreamSubIdRef = React.useRef<string | null>(null);
  const lastTermSeqRef = React.useRef<{ gen: number; seq: number }>({ gen: 0, seq: 0 });
  harnessesRef.current = harnesses;

  const t = React.useCallback(
    (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate(locale, k, v),
    [locale],
  );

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
        const receipt = await client.request<Receipt | null>(
          "journal.receipt",
          { requestId: item.requestId },
          { projectId },
        );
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
    const [sum, gSnap, projList] = await Promise.all([
      client.request("project.inspect", {}, { projectId }),
      client.request<GraphSnapshot>("graph.snapshot", {}, { projectId }),
      client.request<{ projects: ProjectSummaryItem[] }>("host.projects.list"),
    ]);
    setSummary(sum);
    setGraph(gSnap);
    setProjects(projList.projects ?? []);
    seqByProjectRef.current.set(projectId, sum.sequence ?? 0);

    const ids: string[] = (sum.attempts ?? []).map((a: any) => a.id);
    if (ids.includes("R1") && ids.includes("R2")) {
      try {
        const cmp = await client.request<ComparisonReport>(
          "graph.compare",
          { leftId: "R1", rightId: "R2" },
          { projectId },
        );
        setComparison(cmp);
      } catch {
        setComparison(null);
      }
    } else {
      setComparison(null);
    }
  }, []);

  const refreshWorkspace = React.useCallback(async (projectId?: string) => {
    const pid = projectId ?? activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    try {
      const [filesRes, gitRes, diffRes] = await Promise.all([
        client.request<{ files: WorkspaceFileEntry[] }>("workspace.files.list", {}, { projectId: pid }),
        client.request<WorkspaceGitStatus>("workspace.git.status", {}, { projectId: pid }),
        client.request<WorkspaceDiffResult>("workspace.diff.turn", {}, { projectId: pid }),
      ]);
      setWorkspaceFiles(filesRes.files ?? []);
      setGitStatus(gitRes);
      setDiffResult(diffRes);
    } catch {}
  }, []);

  const refreshInbox = React.useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    try {
      const res = await client.request<{ items: InboxItem[] }>("host.inbox.list");
      setInbox(res?.items ?? []);
    } catch {}
  }, []);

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
      const next = useAppStore.getState().updateThreadItemsById(originProjectId, tid, updater);
      const curSlice = useAppStore.getState().getSlice(originProjectId);
      if (activeProjectRef.current === originProjectId && curSlice.activeThreadId === tid) {
        setStreamItems(next);
      }
      if (client) {
        void client
          .request("thread.update", { threadId: tid, items: next }, { projectId: originProjectId })
          .catch(err => {
            setAlert(
              t("center.threadSaveFailed", { message: (err as Error).message }),
              originProjectId,
            );
          });
      }
      return next;
    },
    [setAlert, t],
  );

  const persistActiveThread = React.useCallback(
    (items: WorkbenchItem[]) => {
      const pid = activeProjectRef.current;
      if (!pid) return;
      const tid = useAppStore.getState().getSlice(pid).activeThreadId;
      persistThreadItems(pid, tid, () => items);
    },
    [persistThreadItems],
  );

  const subscribeToProject = React.useCallback(
    async (projectId: string) => {
      const client = clientRef.current;
      if (!client) return;
      const prevPid = activeProjectRef.current;
      if (prevPid) {
        const prevSubs = useAppStore.getState().getSlice(prevPid).activeStreamIds;
        if (prevSubs.length > 0) {
          await Promise.all(
            prevSubs.map(sid =>
              client.request("journal.unsubscribe", { streamId: sid }, { projectId: prevPid }).catch(() => {}),
            ),
          );
          useAppStore.getState().setProjectStreamIds(prevPid, []);
        }
      }
      activeProjectRef.current = projectId;
      setActiveProjectId(projectId);
      setAlertBanner(prev => (prev && prev.projectId && prev.projectId !== projectId ? null : prev));
      setNoticeBanner(prev => (prev && prev.projectId && prev.projectId !== projectId ? null : prev));
      setWireRecords([]);
      if (terminalSubIdRef.current && prevPid) {
        void client.request("terminal.unsubscribe", { streamId: terminalSubIdRef.current }, { projectId: prevPid }).catch(() => {});
        terminalSubIdRef.current = null;
      }
      if (terminalStreamSubIdRef.current && prevPid) {
        void client.request("stream.unsubscribe", { streamId: terminalStreamSubIdRef.current }, { projectId: prevPid }).catch(() => {});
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
      if (sub.snapshot) {
        setSummary(sub.snapshot);
        seqByProjectRef.current.set(projectId, sub.snapshot.sequence ?? sub.sequence ?? after);
      }
      const [evSub, wireSub, threadsRes] = await Promise.all([
        client.request("harness.events.subscribe", {}, { projectId }).catch(() => null),
        client.request("harness.wire.subscribe", {}, { projectId }).catch(() => null),
        client.request<{ threads: ResearchThread[] }>("thread.list", {}, { projectId }).catch(() => ({ threads: [] })),
        refreshProjectState(projectId),
        reconcileOutbox(projectId),
      ]);
      const streamIds = [sub?.streamId, evSub?.streamId, wireSub?.streamId].filter(
        (x): x is string => typeof x === "string" && x.length > 0,
      );
      useAppStore.getState().setProjectStreamIds(projectId, streamIds);
      const loadedThreads = threadsRes?.threads ?? [];
      useAppStore.getState().setProjectThreads(projectId, loadedThreads);
      const curSlice = useAppStore.getState().getSlice(projectId);
      const curThread = loadedThreads.find(t => t.threadId === curSlice.activeThreadId) ?? loadedThreads[0];
      setStreamItems(curThread?.items ?? []);
    },
    [reconcileOutbox, refreshProjectState],
  );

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
        if (pid && client && undo && !["INPUT", "TEXTAREA"].includes((document.activeElement as HTMLElement)?.tagName || "")) {
          e.preventDefault();
          void client
            .request<ResearchThread>("thread.restore", { threadId: undo.threadId, triage: undo.prevTriage }, { projectId: pid })
            .then(restored => {
              const cur = useAppStore.getState().getSlice(pid).threads;
              useAppStore.getState().setProjectThreads(pid, [restored, ...cur.filter(x => x.threadId !== restored.threadId)], restored.threadId);
              useAppStore.getState().setUndoArchived(pid, null);
              setStreamItems(restored.items ?? []);
            })
            .catch(() => {});
        }
        return;
      }
      if (!mod && !e.altKey) {
        const tag = (document.activeElement as HTMLElement)?.tagName || "";
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        const pid = activeProjectRef.current;
        if (!pid) return;
        const slice = useAppStore.getState().getSlice(pid);
        if (slice.threads.length === 0) return;
        const idx = Math.max(0, slice.threads.findIndex(th => th.threadId === slice.activeThreadId));
        if (e.code === "KeyJ" || e.code === "KeyK") {
          const nextIdx = e.code === "KeyJ" ? (idx + 1) % slice.threads.length : (idx - 1 + slice.threads.length) % slice.threads.length;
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
              .request<ResearchThread>("thread.update", { threadId: curTh.threadId, triage: targetBucket }, { projectId: pid })
              .then(updated => {
                const list = useAppStore.getState().getSlice(pid).threads.map(x => (x.threadId === updated.threadId ? updated : x));
                useAppStore.getState().setProjectThreads(pid, list, updated.threadId);
              })
              .catch(() => {});
          }
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setDrawerOpen, setLeftRailOpen, setPaletteOpen, setRightRailOpen, setThreadSearchOpen, t]);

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
          setConnectionError(st === "connected" ? "" : reason || "");
        });

        client.onEvent(ev => {
          if (!mounted) return;
          const payload = ev.payload as any;
          if (ev.topic === "host.inbox") {
            setInbox(payload?.items ?? []);
          } else if (ev.topic === "journal.event") {
            const pid = activeProjectRef.current;
            if (pid && payload?.projectId === pid) {
              seqByProjectRef.current.set(pid, ev.seq ?? payload.seq ?? 0);
              void refreshProjectState(pid);
              void reconcileOutbox(pid);
            }
          } else if (ev.topic === "harness.event") {
            const p = payload;
            if (p?.type === "text.delta" && typeof p.text === "string") {
              const sid = typeof p.sessionId === "string" ? p.sessionId : "";
              const origin = sid ? sessionRegistryRef.current.findActiveTurnBySession(sid) : undefined;
              if (!origin) return;
              const applyDelta = (prev: WorkbenchItem[]): WorkbenchItem[] => {
                const targetIdx = prev.findIndex(x => x.id === origin.cardId);
                if (targetIdx >= 0) {
                  const copy = [...prev];
                  copy[targetIdx] = {
                    ...copy[targetIdx],
                    body: copy[targetIdx].body + p.text,
                    status: "streaming",
                  };
                  return copy;
                }
                const profileName =
                  harnessesRef.current.find(h => h.id === p.profileId)?.name ?? p.profileId ?? "Assistant";
                return [
                  ...prev,
                  {
                    id: origin.cardId,
                    kind: "assistant",
                    title: profileName,
                    body: p.text,
                    status: "streaming",
                    startedAt: origin.startedAt,
                  },
                ];
              };
              const next = useAppStore
                .getState()
                .updateThreadItemsById(origin.projectId, origin.threadId, applyDelta);
              const curSlice = useAppStore.getState().getSlice(origin.projectId);
              if (
                activeProjectRef.current === origin.projectId &&
                curSlice.activeThreadId === origin.threadId
              ) {
                setStreamItems(next);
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
          const [inboxSub, catalog, nb] = await Promise.all([
            client.request<{ items: InboxItem[] }>("host.inbox.subscribe"),
            client.request<{ profiles: HarnessProfile[] }>("harness.catalog.list"),
            client.request("project.notebook").catch(() => []),
          ]);
          if (!mounted) return;
          setInbox(inboxSub.items ?? []);
          const profs = catalog.profiles ?? [];
          setHarnesses(profs);
          if (profs.length > 0 && !profs.some(p => p.id === selectedHarness)) {
            setSelectedHarness(profs[0].id);
          }
          if (profs.length > 1 && !profs.some(p => p.id === reviewerHarness)) {
            setReviewerHarness(profs[1].id);
          }
          setNotebook(nb ?? []);

          let targetProjectId = activeProjectRef.current;
          if (!targetProjectId && cfg.initialProject) {
            const opened = await client.request("host.projects.open", { root: cfg.initialProject });
            targetProjectId = opened.projectId;
          }
          if (!targetProjectId) {
            const list = await client.request<{ projects: ProjectSummaryItem[] }>("host.projects.list");
            setProjects(list.projects ?? []);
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

  const submitReview = async (entry: ClientOutboxEntry, isRetry = false) => {
    const client = clientRef.current;
    if (!client || sendingReviewRef.current) return;
    sendingReviewRef.current = true;
    setBusy(true);
    setAlert("");
    setNotice("");
    try {
      if (!isRetry) {
        await saveOutboxEntry(entry);
        setOutbox(await listOutboxEntries(entry.projectId));
      }
      const receipt = await client.request<Receipt>(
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

  const handleDecideReview = (candidate: string, decision: Decision) => {
    if (!summary) return;
    const entry: ClientOutboxEntry = {
      projectId: summary.projectId,
      bindingId: summary.bindingId,
      candidate,
      decision,
      requestId: crypto.randomUUID(),
      expectedAccepted: summary.accepted,
      expectedTarget: summary.target,
      ...(decision === "Rejected" && reasons[candidate] ? { reason: reasons[candidate] } : {}),
      createdAt: new Date().toISOString(),
    };
    void submitReview(entry, false);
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
        client.request("science.units.check", { massKg: 1, stiffnessNm: 9, seedUnitError: false }),
      ]);
      const now = Date.now();
      const casParams = {
        criterion: String(cas.criterion ?? "SymPy"),
        period: Number(cas.period ?? 0).toFixed(6),
      };
      const unitsParams = {
        criterion: String(units.criterion ?? "Pint SI"),
        observed: String(units.observed ?? "s"),
      };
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
          passed: Boolean(units.passed),
          body: t("center.unitsObserved", unitsParams),
          bodyKey: "center.unitsObserved",
          bodyParams: unitsParams,
        },
      ]);
    } catch (err) {
      setAlert((err as Error).message, originProjectId);
    } finally {
      setBusy(false);
    }
  };

  const handleCrossReview = async () => {
    const originProjectId = activeProjectRef.current;
    const client = clientRef.current;
    if (!originProjectId || !client) return;
    const originThreadId = useAppStore.getState().getSlice(originProjectId).activeThreadId;
    setBusy(true);
    setAlert("");
    setNotice(t("center.reviewDispatching"), originProjectId);
    try {
      const targetAttempt = (summary?.attempts ?? []).some((a: any) => a.id === "R2")
        ? "R2"
        : summary?.attempts?.[0]?.id;
      if (!targetAttempt) throw new Error(t("center.runSampleFirstError"));
      const dispatched = await client.request(
        "review.dispatch",
        {
          attempt: targetAttempt,
          bindingId: summary?.bindingId ?? "oscillator.period",
          reviewerProfileId: reviewerHarness,
          ...(modelPin ? { reviewerModel: modelPin } : {}),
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
          attemptRefs: [targetAttempt],
        },
      ]);
      setNotice("");
      if (activeProjectRef.current === originProjectId) {
        setInspectorTab("graph");
      }
    } catch (err) {
      setNotice("");
      setAlert((err as Error).message, originProjectId);
    } finally {
      setBusy(false);
    }
  };

  const handleLoadModels = React.useCallback((profileId: string, refresh = false) => {
    const client = clientRef.current;
    if (!client) return;
    setLoadingProfileId(profileId);
    void client
      .request<HarnessModelsResult>(
        "harness.models.list",
        { profileId, refresh },
        activeProjectRef.current ? { projectId: activeProjectRef.current } : undefined,
      )
      .then(res => {
        if (res && res.profileId) {
          setModelsByProfile(prev => ({ ...prev, [res.profileId]: res }));
        }
      })
      .catch(() => {})
      .finally(() => {
        setLoadingProfileId(curr => (curr === profileId ? null : curr));
      });
  }, []);

  const executeTurn = async (opts: {
    userText: string;
    effectiveMode: ComposerMode;
    clearDraft: boolean;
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
    const pendingId = `pending-${startedAt}-${Math.random().toString(36).slice(2, 6)}`;
    const sessionKey = makeSessionKey(
      originProjectId,
      originThreadId,
      selectedHarness,
      modelPin,
      permissionMode,
    );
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
      },
      {
        id: pendingId,
        kind: "assistant",
        title: activeTitle,
        body: "",
        status: "thinking",
        startedAt,
        retryContext,
      },
    ];
    const nextInit = useAppStore
      .getState()
      .updateThreadItemsById(originProjectId, originThreadId, appendInitial);
    if (
      activeProjectRef.current === originProjectId &&
      useAppStore.getState().getSlice(originProjectId).activeThreadId === originThreadId
    ) {
      setStreamItems(nextInit);
    }

    // Mark thread active immediately (even while session.start is in flight)
    sessionRegistryRef.current.setActiveTurn({
      projectId: originProjectId,
      threadId: originThreadId,
      cardId: pendingId,
      sessionId: sessionRegistryRef.current.getSession(sessionKey) ?? "",
      startedAt,
    });
    setActiveTurnsByThread(sessionRegistryRef.current.snapshotActiveTurns());

    try {
      let sid = sessionRegistryRef.current.getSession(sessionKey);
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
      sessionRegistryRef.current.setActiveTurn({
        projectId: originProjectId,
        threadId: originThreadId,
        cardId: pendingId,
        sessionId: sid,
        startedAt,
      });
      setActiveTurnsByThread(sessionRegistryRef.current.snapshotActiveTurns());

      const turn = await client.request(
        "harness.turn.send",
        {
          sessionId: sid,
          prompt: userText,
          mode: opts.effectiveMode,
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
      const resolvedTitle = turn?.resolvedModel
        ? `${profileDisplayName} · ${turn.resolvedModel}`
        : activeTitle;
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
        let next: WorkbenchItem[];
        if (idx >= 0) {
          const copy = [...prev];
          const existing = copy[idx];
          copy[idx] = {
            ...existing,
            title: resolvedTitle,
            body: existing.body || turn?.text || "",
            status: finalStatus,
            elapsedMs,
            ...(errorMessage ? { errorMessage } : {}),
            ...(errorCode ? { errorCode } : {}),
            retryContext,
          };
          next = copy;
        } else {
          next = [
            ...prev,
            {
              id: `turn-${turn?.turnId ?? startedAt}`,
              kind: "assistant",
              title: resolvedTitle,
              body: turn?.text || "",
              status: finalStatus,
              elapsedMs,
              ...(errorMessage ? { errorMessage } : {}),
              ...(errorCode ? { errorCode } : {}),
              retryContext,
            },
          ];
        }
        if (turn?.proposedPlan) {
          next = [
            ...next,
            {
              id: `plan-${turn.proposedPlan.planId}`,
              kind: "plan",
              title: turn.proposedPlan.title,
              body: turn.proposedPlan.summary,
              plan: turn.proposedPlan,
            },
          ];
        }
        return next;
      });
      if (turn?.outcome === "completed" || errorCode === "modelNotFound") {
        handleLoadModels(selectedHarness, false);
      }
      if (activeProjectRef.current === originProjectId) {
        await refreshProjectState(originProjectId);
      }
    } catch (err) {
      if (err instanceof ClientRpcError && err.failure.code === "HARNESS_UNAVAILABLE") {
        sessionRegistryRef.current.deleteSession(sessionKey);
      }
      const msg = (err as Error).message;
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
      sessionRegistryRef.current.clearActiveTurn(originProjectId, originThreadId);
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

  const handleLoadEvidence = async (attemptId: string) => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    try {
      const ev = await client.request("graph.evidence.get", { attemptId }, { projectId: pid });
      setEvidence(ev);
      setInspectorTab("evidence");
    } catch (err) {
      setAlert((err as Error).message);
    }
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
    try {
      const opened = await client.request("host.projects.open", { root: picked });
      await subscribeToProject(opened.projectId);
    } catch (err) {
      setAlert((err as Error).message);
    }
  };

  const handleOpenTerminal = async () => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    try {
      if (terminalSubIdRef.current) {
        await client.request("terminal.unsubscribe", { streamId: terminalSubIdRef.current }, { projectId: pid }).catch(() => {});
        terminalSubIdRef.current = null;
      }
      if (terminalStreamSubIdRef.current) {
        await client.request("stream.unsubscribe", { streamId: terminalStreamSubIdRef.current }, { projectId: pid }).catch(() => {});
        terminalStreamSubIdRef.current = null;
      }
      const term = await client.request("terminal.open", { cols: 100, rows: 24 }, { projectId: pid });
      terminalIdRef.current = term.terminalId;
      lastTermSeqRef.current = { gen: Number(term.ptyGeneration ?? 1), seq: 0 };
      setTerminalId(term.terminalId);
      setTerminalChunks([]);
      setTerminalOutput("");
      const sub = await client
        .request("terminal.subscribe", { terminalId: term.terminalId }, { projectId: pid })
        .catch(() => null);
      if (sub?.streamId) terminalSubIdRef.current = sub.streamId;
      if (sub?.buffer) {
        const gen = Number(sub.ptyGeneration ?? term.ptyGeneration ?? 1);
        const seq = Number(sub.seq ?? 0);
        lastTermSeqRef.current = { gen, seq };
        setTerminalChunks([{ seq, data: String(sub.buffer), ptyGeneration: gen, isReplay: true }]);
        setTerminalOutput(stripAnsi(String(sub.buffer)).slice(-128000));
      }
      const streamSub = await client
        .request("stream.subscribe", { streamId: `term-${term.terminalId}` }, { projectId: pid })
        .catch(() => null);
      if (streamSub?.subscriptionId) terminalStreamSubIdRef.current = streamSub.subscriptionId;
      if (streamSub?.text) {
        setStreamOutput(stripAnsi(String(streamSub.text)).slice(-128000));
      }
    } catch (err) {
      setAlert((err as Error).message);
    }
  };

  const handleCloseTerminal = async () => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client || !terminalId) return;
    if (terminalSubIdRef.current) {
      await client.request("terminal.unsubscribe", { streamId: terminalSubIdRef.current }, { projectId: pid }).catch(() => {});
      terminalSubIdRef.current = null;
    }
    if (terminalStreamSubIdRef.current) {
      await client.request("stream.unsubscribe", { streamId: terminalStreamSubIdRef.current }, { projectId: pid }).catch(() => {});
      terminalStreamSubIdRef.current = null;
    }
    try {
      await client.request("terminal.close", { terminalId }, { projectId: pid });
    } catch {}
    terminalIdRef.current = null;
    lastTermSeqRef.current = { gen: 0, seq: 0 };
    setTerminalId(null);
    setTerminalChunks([]);
  };

  const handleSendTerminal = async (data: string) => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client || !terminalId) return;
    try {
      await client.request("terminal.input", { terminalId, data }, { projectId: pid });
    } catch (err) {
      setAlert((err as Error).message);
    }
  };

  const handleResizeTerminal = React.useCallback((cols: number, rows: number) => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client || !terminalId) return;
    void client.request("terminal.resize", { terminalId, cols, rows }, { projectId: pid }).catch(() => {});
  }, [terminalId]);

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
  ) => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    try {
      await client.request(
        "review.objection.decide",
        { reviewId, objectionId, status, reason: `Decided as ${status} in UI` },
        { projectId: pid },
      );
      await Promise.all([refreshProjectState(pid), refreshInbox()]);
    } catch (err) {
      setAlert((err as Error).message, pid);
    }
  };

  const handleProbeHarnesses = React.useCallback(() => {
    void clientRef.current
      ?.request<{ results: any[] }>("harness.profile.probe", { checkVersion: false })
      .then(res => {
        const map: Record<string, { cliStatus: string; authStatus: string }> = {};
        for (const r of res.results ?? []) {
          map[r.profileId] = { cliStatus: r.cliStatus, authStatus: r.authStatus };
        }
        setProbeMap(map);
      })
      .catch(() => {});
  }, []);

  const handleOpenOscillatorSample = async () => {
    const client = clientRef.current;
    if (!client) return;
    setBusy(true);
    setAlert("");
    try {
      const sample = await client.request<{
        projectId: string;
        root: string;
        alreadyInitialized?: boolean;
      }>("host.sample.open", {
        sampleId: "oscillator",
      });
      await subscribeToProject(sample.projectId);
      await Promise.all([refreshProjectState(sample.projectId), refreshInbox()]);
      const sampleSlice = useAppStore.getState().getSlice(sample.projectId);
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
        persistThreadItems(sample.projectId, sampleThreadId, prev => [
          ...prev,
          {
            id: "oscillator-sample-card",
            kind: "assistant",
            title: t("center.oscillatorSampleTitle"),
            titleKey: "center.oscillatorSampleTitle",
            body: t("center.oscillatorSampleBody"),
            bodyKey: "center.oscillatorSampleBody",
            tex: String.raw`T_1 = 2\pi\sqrt{\frac{1}{4}} = \pi\text{ s}, \qquad T_2 = 2\pi\sqrt{\frac{1}{9}} = \frac{2\pi}{3}\text{ s}`,
            attemptRefs: ["R1", "R2", "unit-error"],
          },
        ]);
      }
    } catch (err) {
      setAlert((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const paletteActions: PaletteAction[] = [
    {
      id: "open-settings",
      label: t("palette.openSettings"),
      hint: "Ctrl+,",
      run: () => setViewMode("settings"),
    },
    { id: "lang-en", label: t("palette.switchEn"), hint: "EN", run: () => setLocale("en") },
    { id: "lang-ru", label: t("palette.switchRu"), hint: "RU", run: () => setLocale("ru") },
    {
      id: "toggle-theme",
      label: t("palette.toggleTheme"),
      hint: theme,
      run: () => setThemeState(th => (th === "dark" ? "light" : "dark")),
    },
    {
      id: "toggle-drawer",
      label: t("palette.toggleDrawer"),
      hint: "Ctrl+J",
      run: () => setDrawerOpen(v => !v),
    },
    { id: "run-osc", label: t("composer.sampleOscillatorIsolated"), run: () => void handleOpenOscillatorSample() },
    { id: "run-checks", label: t("center.quickChecks"), run: () => void handleRunChecks() },
    { id: "tab-diff", label: t("inspector.tabDiff"), run: () => { setInspectorTab("diff"); void refreshWorkspace(); } },
    { id: "tab-graph", label: t("inspector.tabGraph"), run: () => setInspectorTab("graph") },
    ...projects.map(p => ({
      id: `proj-${p.projectId}`,
      label: `${t("rail.projects")}: ${p.root}`,
      hint: `seq ${p.sequence}`,
      run: () => void subscribeToProject(p.projectId),
    })),
  ];

  const activeProject = projects.find(p => p.projectId === activeProjectId);
  const projectLabel = activeProject
    ? formatProjectDisplayName(activeProject.root, projects)
    : "";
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
      {viewMode === "settings" ? (
        <SettingsView
          locale={locale}
          theme={theme}
          agentLang={agentLang}
          manuscriptLang={manuscriptLang}
          connection={connection}
          harnesses={harnesses}
          probeMap={probeMap}
          reviewerHarness={reviewerHarness}
          permissionMode={permissionMode}
          activeTab={settingsTab}
          onSelectTab={setSettingsTab}
          onBack={() => setViewMode("workspace")}
          onSetLocale={setLocale}
          onSetAgentLang={setAgentLang}
          onSetManuscriptLang={setManuscriptLang}
          onToggleTheme={() => setThemeState(th => (th === "dark" ? "light" : "dark"))}
          onProbeHarnesses={handleProbeHarnesses}
          onOpenCustomAcpModal={() => setCustomAcpModalOpen(true)}
          onSelectReviewerHarness={setReviewerHarness}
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
              <button type="button" className="ghost" onClick={() => setAlert("")}>
                ×
              </button>
            </div>
          )}
          {connectionError && (
            <div role="status" className="banner warn" style={{ margin: "6px 12px 0" }}>
              {t("status.reconnecting")} · {connectionError}
            </div>
          )}
          {noticeBanner && (!noticeBanner.projectId || noticeBanner.projectId === activeProjectId) && (
            <div role="status" className="banner status" style={{ margin: "6px 12px 0" }}>
              <span>{noticeBanner.text}</span>
              <button type="button" className="ghost" onClick={() => setNotice("")}>
                ×
              </button>
            </div>
          )}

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
                  onSelectProject={pid => {
                    void subscribeToProject(pid);
                    if (leftIsOverlay) setLeftRailOpen(false);
                  }}
                  onOpenProject={() => void handleOpenProject()}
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
                      .then(updated => {
                        const list = useAppStore
                          .getState()
                          .getSlice(pid)
                          .threads.map(x => (x.threadId === updated.threadId ? updated : x));
                        useAppStore.getState().setProjectThreads(pid, list);
                      })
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
                    void client
                      .request<ResearchThread>(
                        "thread.restore",
                        { threadId: undoArchived.threadId, triage: undoArchived.prevTriage },
                        { projectId: pid },
                      )
                      .then(restored => {
                        const cur = useAppStore.getState().getSlice(pid).threads;
                        useAppStore
                          .getState()
                          .setProjectThreads(
                            pid,
                            [restored, ...cur.filter(x => x.threadId !== restored.threadId)],
                            restored.threadId,
                          );
                        useAppStore.getState().setUndoArchived(pid, null);
                        setStreamItems(restored.items ?? []);
                      })
                      .catch(() => {});
                  }}
                  onDecideApproval={(pid, approvalId, decision: ApprovalDecision) => {
                    void clientRef.current
                      ?.request("harness.approval.decide", { approvalId, decision }, { projectId: pid })
                      .then(() => refreshInbox())
                      .catch(err => setAlert((err as Error).message, pid));
                  }}
                  onInspectInboxItem={item => {
                    if (item.projectId !== activeProjectId) {
                      void subscribeToProject(item.projectId);
                    }
                    setInspectorTab(item.kind === "objection" ? "graph" : "evidence");
                    setRightRailOpen(true);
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

            <CenterStage
              locale={locale}
              projects={projects}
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
              prompt={prompt}
              draftStash={draftStash}
              promptHistory={promptHistory}
              attempts={(summary?.attempts ?? []).map((a: any) => ({ id: a.id, status: a.status }))}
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
              connected={connection === "connected"}
              openModelPickerSeq={openModelPickerSeq}
              items={streamItems}
              onSelectProject={pid => void subscribeToProject(pid)}
              onOpenProject={() => void handleOpenProject()}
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
              onChangePermissionMode={p => {
                setPermissionMode(p);
              }}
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
                  .request(
                    "harness.turn.queue",
                    { sessionId: sid, prompt: text, mode },
                    { projectId: pid },
                  )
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
                  .request(
                    "harness.turn.steer",
                    { sessionId: sid, prompt: text, mode },
                    { projectId: pid },
                  )
                  .catch(err => setAlert((err as Error).message, pid));
              }}
              onCancelTurn={() => void handleCancelTurn()}
              onRetryTurn={ctx => void handleRetryTurn(ctx)}
              onSwitchModel={() => setOpenModelPickerSeq(s => s + 1)}
              onApprovePlan={planId => {
                const pid = activeProjectRef.current;
                const client = clientRef.current;
                if (!pid || !client) return;
                void client
                  .request<ProposedPlan>("harness.plan.approve", { planId }, { projectId: pid })
                  .then(updated => {
                    setStreamItems(prev => {
                      const next = prev.map(it => (it.plan?.planId === planId ? { ...it, plan: updated } : it));
                      persistActiveThread(next);
                      return next;
                    });
                  })
                  .catch(err => setAlert((err as Error).message));
              }}
              onRejectPlan={planId => {
                const pid = activeProjectRef.current;
                const client = clientRef.current;
                if (!pid || !client) return;
                void client
                  .request<ProposedPlan>("harness.plan.reject", { planId }, { projectId: pid })
                  .then(updated => {
                    setStreamItems(prev => {
                      const next = prev.map(it => (it.plan?.planId === planId ? { ...it, plan: updated } : it));
                      persistActiveThread(next);
                      return next;
                    });
                  })
                  .catch(err => setAlert((err as Error).message));
              }}
              onQuickOscillator={() => void handleOpenOscillatorSample()}
              onQuickChecks={() => void handleRunChecks()}
              onQuickCrossReview={() => void handleCrossReview()}
              onVerifyStore={() => void handleVerifyStore()}
              onOpenEvidence={id => {
                setRightRailOpen(true);
                void handleLoadEvidence(id);
              }}
            />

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
                  locale={locale}
                  width={panelSizes.right}
                  isOverlay={rightIsOverlay}
                  isFullscreen={isNarrow}
                  onCloseOverlay={() => setRightRailOpen(false)}
                  tab={inspectorTab}
                  onSelectTab={setInspectorTab}
                  summary={summary}
                  graph={graph}
                  comparison={comparison}
                  evidence={evidence}
                  filter={filter}
                  onChangeFilter={setFilter}
                  reasons={reasons}
                  onChangeReason={(id, val) => setReasons(prev => ({ ...prev, [id]: val }))}
                  busy={busy}
                  connected={connection === "connected"}
                  outbox={outbox}
                  onDecideReview={handleDecideReview}
                  onRetryOutbox={entry => void submitReview(entry, true)}
                  onLoadEvidence={id => void handleLoadEvidence(id)}
                  onDecideObjection={(revId, objId, status) => void handleDecideObjection(revId, objId, status)}
                  workspaceFiles={workspaceFiles}
                  selectedFile={selectedFile}
                  onReadFile={rel => {
                    const pid = activeProjectRef.current;
                    if (!pid) return;
                    void clientRef.current
                      ?.request("workspace.files.read", { path: rel }, { projectId: pid })
                      .then(setSelectedFile)
                      .catch(err => setAlert((err as Error).message));
                  }}
                  gitStatus={gitStatus}
                  diffResult={diffResult}
                  notebook={notebook}
                  onRefreshWorkspace={() => void refreshWorkspace()}
                  onInsertDiffComment={(filePath, lineNum, lineText) => {
                    const snippet = `<file path="${filePath}"/> L${lineNum}: \`${lineText.trim().slice(0, 80)}\`\n`;
                    setPrompt(prev => (prev ? `${prev}\n${snippet}` : snippet));
                  }}
                />
              </>
            )}
          </div>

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

      <CommandPalette
        locale={locale}
        open={paletteOpen}
        actions={paletteActions}
        onClose={() => setPaletteOpen(false)}
      />

      <CustomAcpModal
        locale={locale}
        open={customAcpModalOpen}
        onClose={() => setCustomAcpModalOpen(false)}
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
          const catalog = await client.request<{ profiles: HarnessProfile[] }>("harness.catalog.list");
          setHarnesses(catalog.profiles ?? []);
        }}
      />
    </div>
  );
}
