import { DeskProvider, Desk } from "./components/ScientificWorkspace.tsx";
import { artifact } from "./components/DataTableViewer/Workbench.tsx";
import React from "react";
import { useShallow } from "zustand/react/shallow";
import { type ScientificPlotPayload } from "../../../packages/contracts/src/browser.ts";
import { resolveBootstrap, type BootstrapConfig } from "./bootstrap.ts";
import { agentName, useAgents } from "./store/agents.ts";
import { setAlert, setNotice } from "./store/banners.ts";
import { showChat } from "./store/chats.ts";
import { useDecidingApprovals } from "./store/decidingApprovals.ts";
import { setReason, useDecisions } from "./store/decisions.ts";
import { historyChanged, selection, useNavigation } from "./store/navigation.ts";
import { createChat, setProjectTrust } from "./store/projectCommands.ts";
import { openData, openProjectId, ownResults, shownResults, useProjectData } from "./store/projectData.ts";
import {
  closeTerminal,
  openTerminal,
  readComparison,
  readFile,
  resizeTerminal,
  sendToTerminal,
} from "./store/projectQueries.ts";
import { loadProjectList, useProjectList } from "./store/projectList.ts";
import { useAppStore } from "./store/useAppStore.ts";
import { WsTransportClient, type ConnectionState } from "./transport/client.ts";
import { Banners } from "./components/Banners.tsx";
import { BottomDrawer } from "./components/BottomDrawer.tsx";
import { CenterStage } from "./components/CenterStage.tsx";
import { LeftRail } from "./components/LeftRail.tsx";
import { formatProjectDisplayName } from "./lib/projectDisplay.ts";
import { makeThreadKey } from "./lib/sessionRegistry.ts";
import { RightInspector } from "./components/RightInspector.tsx";
import { DecisionHoldLayer } from "./components/DecisionConfirm.tsx";
import { SampleProgressAnnounce } from "./components/SampleOpenStatus.tsx";
import { ResizeHandle } from "./components/ResizeHandle.tsx";
import { ReviewDispatchModal } from "./components/ReviewDispatchModal.tsx";
import { TopBar } from "./components/TopBar.tsx";
import { LayerStackProvider, LAYER_PRIORITY, useLayer } from "./hooks/useLayerStack.ts";
import { useApprovalInbox } from "./hooks/useApprovalInbox.ts";
import { useComposer } from "./hooks/useComposer.ts";
import { useLogJob } from "./hooks/useLogJob.ts";
import { usePreferences } from "./hooks/usePreferences.ts";
import { useResizablePanels } from "./hooks/useResizablePanels.ts";
import { useRunOutput } from "./hooks/useRunOutput.ts";
import { useShortcuts } from "./hooks/useShortcuts.ts";
import { useTranslate } from "./hooks/useTranslate.ts";
import { runQuickChecks } from "./lib/quickChecks.ts";
import { threadApprovals } from "./lib/approvals.ts";
import { confirmCrossReview, openCrossReview } from "./lib/crossReviewCommands.ts";
import { quiet } from "./lib/dispatcher.ts";
import { layoutOf } from "./lib/layout.ts";
import { createEventRouter } from "./lib/eventRouter.ts";
import { turnCommands } from "./lib/turnCommands.ts";
import { Palette } from "./views/Palette.tsx";
import { CustomAgent, Settings } from "./views/Settings.tsx";
import { isRefusedProject, openFailureText } from "./lib/projectFailures.ts";
import { createWindowCommands } from "./lib/windowCommands.ts";

const { change: changeProject } = useProjectData.getState();
const { setState: setAgents } = useAgents;

export function App() {
  return (
    <LayerStackProvider>
      <AppInner />
    </LayerStackProvider>
  );
}

function AppInner() {
  const clientRef = React.useRef<WsTransportClient | null>(null);
  const preferences = usePreferences(loc => clientRef.current?.setLocale(loc));
  const { locale, setLocale, agentLang, manuscriptLang, theme, toggleTheme } = preferences;

  const [connection, setConnection] = React.useState<ConnectionState>("connecting");
  const [connectionError, setConnectionError] = React.useState("");
  const busy = useAppStore(s => s.busy);

  const { projects, recent: recentProjects, sampleOpening } = useProjectList();
  const activeProjectId = useProjectData(s => s.activeProjectId);
  const projectData = useProjectData(openData);
  const { outbox, reviewConflict, files, gitStatus, diff, selectedFile, wire, terminal, unsavedCards } = projectData;
  const { selectedAttemptId, evidence, compared, packet, approvals: approvalHistory } = projectData;
  const { leftId: compareLeftId, rightId: compareRightId } = compared;
  const wasInProject = useProjectData(s => s.before.summary !== null);
  const { terminalId } = terminal;
  const results = useProjectData(useShallow(shownResults));
  const resultsAreOwn = useProjectData(ownResults) !== null;
  const { graph, syncedAt } = results;
  const summary: any = results.summary;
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
    open: target => void commands.needsYou.openApproval(target),
    decide: click => void commands.needsYou.decideFromNotice(click),
  });
  const approvalBusy = useDecidingApprovals(s => s.keys);

  const { harnesses, probeMap, modelsByProfile, loadingProfileId, hostConfig, reviewerHarness, reviewerModelPin } =
    useAgents();
  const view = useNavigation();
  const inspectorScrollRef = React.useRef<HTMLDivElement | null>(null);
  const activeTurnsByThread = useAppStore(s => s.activeTurns);

  const leftRailOpen = useAppStore(s => s.leftRailOpen);
  const rightRailOpen = useAppStore(s => s.rightRailOpen);
  const viewMode = useAppStore(s => s.viewMode);
  const setLeftRailOpen = useAppStore(s => s.setLeftRailOpen);
  const setRightRailOpen = useAppStore(s => s.setRightRailOpen);
  const setViewMode = useAppStore(s => s.setViewMode);
  const drawerOpen = useAppStore(s => s.drawerOpen);
  const setDrawerOpen = useAppStore(s => s.setDrawerOpen);
  const drawerTab = useAppStore(s => s.drawerTab);
  const setDrawerTab = useAppStore(s => s.setDrawerTab);
  const inspectorTab = useAppStore(s => s.inspectorTab);
  const setInspectorTab = useAppStore(s => s.setInspectorTab);
  const paletteOpen = useAppStore(s => s.paletteOpen);
  const setPaletteOpen = useAppStore(s => s.setPaletteOpen);
  const threadSearchOpen = useAppStore(s => s.threadSearchOpen);
  const setThreadSearchOpen = useAppStore(s => s.setThreadSearchOpen);
  const threadSearchQuery = useAppStore(s => s.threadSearchQuery);
  const setThreadSearchQuery = useAppStore(s => s.setThreadSearchQuery);
  const byProject = useAppStore(s => s.byProject);

  const { reasons, held: heldDecision, returnFocusTo } = useDecisions();
  const activeSlice = activeProjectId ? byProject[activeProjectId] : undefined;
  const projectThreads = activeSlice?.threads ?? [];
  const activeThreadId = activeSlice?.activeThreadId ?? null;
  const activeThread = projectThreads.find(th => th.threadId === activeThreadId);
  const shownItems = activeThread?.items ?? unsavedCards;

  const [viewport, setViewport] = React.useState(() => ({
    w: typeof window !== "undefined" ? window.innerWidth : 1360,
    h: typeof window !== "undefined" ? window.innerHeight : 860,
  }));

  React.useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const { isNarrow, isShort, leftIsOverlay, rightIsOverlay } = layoutOf(viewport.w, viewport.h, rightRailOpen);

  // On initial narrow load, avoid covering the canvas with both overlays at once.
  const prevNarrowRef = React.useRef(isNarrow);
  React.useEffect(() => {
    if (isNarrow && !prevNarrowRef.current) {
      setLeftRailOpen(false);
      setRightRailOpen(false);
    }
    prevNarrowRef.current = isNarrow;
  }, [isNarrow, setLeftRailOpen, setRightRailOpen]);

  const panels = useResizablePanels(
    viewport.w,
    viewport.h,
    leftRailOpen && !leftIsOverlay,
    rightRailOpen && !rightIsOverlay,
  );

  const composer = useComposer(activeProjectId, activeThreadId);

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

  const bootstrapRef = React.useRef<BootstrapConfig | null>(null);
  const probeMode = Boolean(bootstrapRef.current?.probeMode);
  const { logState, startLogJob, cancelLogJob } = useLogJob(
    clientRef,
    activeProjectId,
    connection === "connected",
    probeMode,
  );
  const runOutputs = useRunOutput(clientRef, activeProjectId, summary, drawerOpen && drawerTab === "logs");
  const t = useTranslate(locale);
  const [commands] = React.useState(() =>
    createWindowCommands({
      client: () => clientRef.current,
      t,
      showInbox: setInbox,
      configChanged: composer.applySettings,
      page: {
        scrollTop: () => inspectorScrollRef.current?.scrollTop ?? 0,
        scrollTo: top =>
          requestAnimationFrame(() => {
            if (inspectorScrollRef.current) inspectorScrollRef.current.scrollTop = top;
          }),
        focus: testId =>
          requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.focus()),
        width: () => window.innerWidth,
        layout: () => layoutOf(window.innerWidth, window.innerHeight, useAppStore.getState().rightRailOpen),
        pickFolder: async () =>
          window.adeptDesktop?.pickProject
            ? await window.adeptDesktop.pickProject()
            : window.prompt(t("notice.openProjectPrompt")),
        revealApproval,
        decisionFailed: () => void window.adeptDesktop?.approvalFailed?.(),
      },
    }),
  );
  const { dispatch, hostOrder, registry, showTurns, chats, agents, decisions, navigation, needsYou } = commands;
  const { refreshResults, refreshWorkspace, refreshInbox, refreshApprovals } = commands;

  React.useEffect(() => {
    if (activeProjectId && activeThreadId && connection === "connected") void refreshApprovals(activeProjectId);
  }, [activeProjectId, activeThreadId, connection, refreshApprovals]);

  const activeThreadApprovals = React.useMemo(() => {
    if (!activeProjectId || !activeThreadId) return [];
    const history = approvalHistory?.threadId === activeThreadId ? approvalHistory.items : [];
    return threadApprovals(history, inbox, activeProjectId, activeThreadId);
  }, [approvalHistory, inbox, activeProjectId, activeThreadId]);
  const activeApprovalBusy = React.useMemo(() => {
    const prefix = `${activeProjectId}::`;
    return new Set([...approvalBusy].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length)));
  }, [approvalBusy, activeProjectId]);

  React.useEffect(() => decisions.start(), [decisions]);

  useShortcuts(commands);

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
          hostId: cfg.hostId,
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
            composer.hostLost();
          }
          setConnectionError(st === "connected" ? "" : reason || "");
        });

        const routeEvent = createEventRouter({
          activeProject: openProjectId,
          projectOfStream: useAppStore.getState().projectOfStream,
          registry,
          inbox: state => {
            if (hostOrder.takesInbox(state)) setInbox(state.items);
          },
          settings: agents.applyConfig,
          projectChanged: (pid, sequence) => {
            changeProject(pid, { sequence });
            void refreshResults(pid);
            void decisions.refreshOutbox(pid);
            void refreshApprovals(pid);
          },
          savedChat: (projectId, threadId) => client.request("thread.history", { threadId }, { projectId }),
          settleTurns: chats.settleTurns,
          showText: chats.showTurn,
          showTurns,
          wire: useProjectData.getState().addWireRecord,
          terminal: useProjectData.getState().addTerminalText,
        });
        client.onEvent(ev => {
          if (mounted) routeEvent(ev);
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
                agents.applyConfig(sub.config, connection);
                return sub;
              })
              .catch(() => null),
            agents.loadAgents(client),
            agents.loadKeychain(client).catch(() => {}),
            agents.loadDiagnostics(client).catch(() => {}),
          ]);
          if (!mounted) return;
          if (hostOrder.takesInbox(inboxSub, connection)) setInbox(inboxSub.items);
          await agents.takeFirstSettings(client, cfgSub, connection);

          composer.keepKnownAgent(useAgents.getState().harnesses);
          setNotebook(nb ?? []);

          let targetProjectId = openProjectId();
          if (!targetProjectId && cfg.initialProject) {
            try {
              const opened = await client.request("host.projects.open", { root: cfg.initialProject });
              targetProjectId = opened.projectId;
            } catch (err) {
              // The host answered, so this is no lost connection: the other projects stay usable.
              if (!isRefusedProject(err)) throw err;
              setAlert(openFailureText(t, err, cfg.initialProject), null);
            }
          }
          if (!targetProjectId) {
            const list = await loadProjectList(client);
            targetProjectId = list.projects?.[0]?.projectId ?? null;
          }
          if (targetProjectId) {
            await commands.projects.open(targetProjectId);
          }
        };

        client.onReconnect(() => {
          void syncAfterConnect();
        });

        await client.connect();
        if (!mounted) return;
        await syncAfterConnect();
      } catch (err) {
        if (!mounted || clientRef.current?.getState() === "foreignHost") return;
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

  React.useEffect(() => {
    const pid = activeProjectId;
    const client = clientRef.current;
    if (!pid || !client) return;
    const readPlot = (figure: object) =>
      artifact((m, p) => client.request(m, p, { projectId: pid }), figure, t) as Promise<ScientificPlotPayload>;
    void readComparison(client, pid, readPlot);
  }, [activeProjectId, compareLeftId, compareRightId]);

  const confirmReview = () =>
    confirmCrossReview(
      { dispatch, chats, t, refreshResults, refreshInbox },
      { profileId: reviewerHarness, model: reviewerModelPin },
    );

  const turns = turnCommands(
    {
      dispatch,
      registry,
      chats,
      showTurns,
      t,
      loadModels: agents.loadModels,
      refreshResults,
      refreshInbox,
    },
    {
      agent: {
        profileId: composer.selectedHarness,
        model: composer.modelPin,
        permissionMode: composer.permissionMode,
      },
      agentName: harnesses.find(h => h.id === composer.selectedHarness)?.name ?? composer.selectedHarness,
      models: modelsByProfile[composer.selectedHarness],
      prompt: composer.prompt,
      clearPrompt: () => composer.setPrompt(""),
      mode: composer.mode,
      agreePlanFirst: composer.agreePlanFirst,
      agentLang,
      manuscriptLang,
    },
  );

  const handleOpenTerminal = () => dispatch(({ client, projectId }) => openTerminal(client, projectId));

  const handleCloseTerminal = () => dispatch(({ client, projectId }) => closeTerminal(client, projectId, terminalId));

  const handleSendTerminal = (data: string) =>
    dispatch(({ client, projectId }) => sendToTerminal(client, projectId, terminalId, data));

  const handleResizeTerminal = React.useCallback(
    (cols: number, rows: number) =>
      void dispatch(({ client, projectId }) => resizeTerminal(client, projectId, terminalId, { cols, rows }), quiet),
    [dispatch, terminalId],
  );

  const handleVerifyStore = () =>
    dispatch(async ({ projectId, send }) => {
      const res = await send("journal.verify");
      setNotice(t("notice.storeVerified", { objects: res.objectsVerified, seq: res.sequence }), projectId);
    });

  const [importSignal, beginImport] = React.useState(0);
  const openImport = () => {
    setRightRailOpen(true);
    setInspectorTab("evidence");
    beginImport(n => n + 1);
  };

  const activeProject = projects.find(p => p.projectId === activeProjectId);
  const activeProjectTrusted = activeProject ? activeProject.trusted : undefined;
  const projectLabel = activeProject ? formatProjectDisplayName(activeProject.root, projects) : "";
  const activeThreadTitle = activeThread?.title ?? "";

  const handleCreateThread = () => void dispatch(command => createChat(command, t("threads.new")));
  const handleSetProjectTrust = (trusted: boolean) =>
    dispatch(command =>
      setProjectTrust(command, trusted, () =>
        clientRef.current ? loadProjectList(clientRef.current) : Promise.resolve(),
      ),
    );

  return (
    <div className={`shell ${panels.dragging ? "is-resizing" : ""}`}>
      <DecisionHoldLayer
        locale={locale}
        held={heldDecision}
        returnFocusTo={returnFocusTo}
        onUndo={decisions.undo}
        onSendNow={decisions.sendNow}
      />
      <SampleProgressAnnounce locale={locale} opening={sampleOpening} />
      {viewMode === "settings" ? (
        <Settings
          agents={agents}
          preferences={preferences}
          connection={connection}
          isDesktop={bootstrapRef.current?.clientKind === "desktop"}
          permissionMode={composer.permissionMode}
          approvalNotices={noticeSwitch}
          onResetPanelSizes={panels.resetAllPanels}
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
            projectTrusted={activeProjectTrusted}
            onInspectTrust={() => {
              setRightRailOpen(true);
              setInspectorTab("diff");
            }}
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

          <Banners
            locale={locale}
            activeProjectId={activeProjectId}
            connection={connection}
            connectionError={connectionError}
          />

          <DeskProvider
            paperTask={view.paperTask}
            clearPaperTask={() => useNavigation.setState({ paperTask: null })}
            key={activeProjectId}
            pid={activeProjectId}
            tid={activeThreadId}
            locale={locale}
            projects={projects}
            client={clientRef.current}
            manager={selection}
            restore={view.deskRestore}
            historyBack={navigation.back}
            historyForward={navigation.forward}
            onHistoryChange={historyChanged}
            epoch={view.scienceEpoch}
            openAttempt={id => void navigation.loadEvidence(activeProjectId, id)}
            railOpen={rightRailOpen}
            setRailOpen={setRightRailOpen}
            back={tid => {
              if (tid !== activeThreadId) showChat(activeProjectId, tid);
            }}
            openGallery={(kind: "gallery" | "manuscript" = "gallery") => commands.projects.openGallery(kind)}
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
                    width={panels.sizes.left}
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
                    lastSyncedAt={syncedAt}
                    onRetryOutbox={decisions.retry}
                    onSelectProject={pid => {
                      void commands.projects.select(pid);
                      if (leftIsOverlay) setLeftRailOpen(false);
                    }}
                    onOpenProject={() => void commands.projects.openFolder()}
                    onCloseProject={pid => void commands.projects.close(pid)}
                    onSelectThread={tid => {
                      const pid = openProjectId();
                      if (!pid) return;
                      useAppStore.getState().setActiveThreadId(pid, tid);
                      if (leftIsOverlay) setLeftRailOpen(false);
                    }}
                    onCreateThread={handleCreateThread}
                    onSetThreadTriage={(tid, triage) => void dispatch(command => chats.move(command, tid, triage))}
                    onArchiveThread={tid => {
                      const chat = projectThreads.find(x => x.threadId === tid);
                      if (chat) void dispatch(command => chats.archive(command, chat));
                    }}
                    onUndoArchive={() => {
                      const pid = openProjectId();
                      if (pid && undoArchived) void chats.restore(pid, undoArchived);
                    }}
                    approvalBusy={approvalBusy}
                    onDecideApproval={needsYou.decide}
                    onInspectInboxItem={item => {
                      void needsYou.inspect(item);
                      if (leftIsOverlay) setLeftRailOpen(false);
                    }}
                    onOpenSettings={() => setViewMode("settings")}
                    onSetLocale={setLocale}
                    onToggleTheme={toggleTheme}
                    onCloseOverlay={() => setLeftRailOpen(false)}
                  />
                  {!leftIsOverlay && <ResizeHandle side="left" panels={panels} t={t} />}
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
                  selectedHarness={composer.selectedHarness}
                  reviewerHarness={reviewerHarness}
                  modelPin={composer.modelPin}
                  reasoning={composer.reasoning}
                  speed={composer.speed}
                  mode={composer.mode}
                  permissionMode={composer.permissionMode}
                  maxPermissionCeiling={composer.permissionCeiling}
                  planGatePolicyEnabled={hostConfig?.requirePlanGateForMutating !== false}
                  agreePlanFirst={composer.agreePlanFirst}
                  onToggleAgreePlanFirst={composer.setAgreePlanFirst}
                  prompt={composer.prompt}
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
                  workspaceFiles={files}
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
                  openModelPickerSeq={composer.modelPickerSeq}
                  items={shownItems}
                  loading={wasInProject && Boolean(activeProjectId) && !activeSlice?.loaded}
                  approvals={activeThreadApprovals}
                  approvalBusy={activeApprovalBusy}
                  onDecideApproval={(approvalId, decision) => {
                    if (activeProjectId) void needsYou.decide(activeProjectId, approvalId, decision);
                  }}
                  onSelectProject={pid => void commands.projects.select(pid)}
                  onOpenProject={() => void commands.projects.openFolder()}
                  onOpenRecent={entry => void commands.projects.openRecent(entry)}
                  onCreateThread={handleCreateThread}
                  onOpenSampleProject={() => void commands.projects.openOscillator()}
                  onLoadModels={agents.loadModels}
                  onSelectModel={composer.selectModel}
                  onSelectReviewerHarness={id => setAgents({ reviewerHarness: id })}
                  onChangeReasoning={composer.changeReasoning}
                  onChangeSpeed={composer.changeSpeed}
                  onChangeMode={composer.setMode}
                  onChangePermissionMode={composer.choosePermission}
                  onChangePrompt={composer.setPrompt}
                  onStashDraft={composer.stashDraft}
                  onRestoreDraft={composer.restoreDraft}
                  onChangeSearchQuery={setThreadSearchQuery}
                  onCloseSearch={() => {
                    setThreadSearchOpen(false);
                    setThreadSearchQuery("");
                  }}
                  onSendTurn={() => void turns.send()}
                  onQueueTurn={() => void turns.followUp("queue")}
                  onSteerTurn={() => void turns.followUp("steer")}
                  onCancelTurn={() => void turns.cancel()}
                  onRetryTurn={ctx => void turns.retry(ctx)}
                  onSwitchModel={composer.openModelPicker}
                  onApprovePlan={planId => void turns.approvePlan(planId)}
                  onRejectPlan={planId => void turns.rejectPlan(planId)}
                  onRevisePlan={(planId, steps, summary) => void turns.revisePlan(planId, steps, summary)}
                  onQuickOscillator={() => void commands.projects.openOscillator()}
                  onQuickChecks={() => void commands.runQuickChecks()}
                  onQuickCrossReview={() => void openCrossReview(dispatch, t)}
                  onVerifyStore={() => void handleVerifyStore()}
                  onOpenEvidence={id => {
                    setRightRailOpen(true);
                    void navigation.loadEvidence(activeProjectId, id);
                  }}
                />
              </Desk>
              {rightRailOpen && (
                <>
                  {!rightIsOverlay && <ResizeHandle side="right" panels={panels} t={t} />}
                  <RightInspector
                    scienceEpoch={view.scienceEpoch}
                    dataClient={clientRef.current}
                    importSignal={importSignal}
                    dataProject={activeProjectId}
                    locale={locale}
                    width={panels.sizes.right}
                    isOverlay={rightIsOverlay}
                    isFullscreen={isNarrow}
                    onCloseOverlay={() => setRightRailOpen(false)}
                    tab={inspectorTab}
                    onSelectTab={navigation.selectTab}
                    canNavBack={selection.canBack()}
                    canNavForward={selection.canForward()}
                    onNavBack={navigation.back}
                    onNavForward={navigation.forward}
                    scrollRef={inspectorScrollRef}
                    onScrollInspector={scrollTop => {
                      selection.updateCurrent({ scrollPosition: scrollTop });
                    }}
                    selectedAttemptId={selectedAttemptId}
                    compareLeftId={compareLeftId}
                    compareRightId={compareRightId}
                    compareMode={view.compareMode}
                    leftEvidence={compared.left}
                    rightEvidence={compared.right}
                    resultsAreOwn={resultsAreOwn}
                    onChangeCompareLeft={leftId => navigation.compare({ leftId })}
                    onChangeCompareRight={rightId => navigation.compare({ rightId })}
                    onChangeCompareMode={navigation.setCompareMode}
                    graphViewport={
                      activeProjectId
                        ? selection.getGraphViewport(activeProjectId, selectedAttemptId || "root")
                        : undefined
                    }
                    onGraphViewportChange={vp => {
                      if (activeProjectId) {
                        selection.setGraphViewport(activeProjectId, selectedAttemptId || "root", vp);
                      }
                    }}
                    graphView={view.graphView}
                    onGraphView={navigation.showGraphView}
                    graphDepth={view.graphDepth}
                    onChangeGraphDepth={graphDepth => navigation.adjust({ graphDepth })}
                    graphFullscreen={view.graphFullscreen}
                    onChangeGraphFullscreen={graphFullscreen => navigation.adjust({ graphFullscreen })}
                    graphFocusedNodeId={view.focusedNodeId}
                    onChangeGraphFocusedNodeId={focusedNodeId => navigation.adjust({ focusedNodeId })}
                    onSelectAttemptFromGraph={navigation.selectAttemptFromGraph}
                    onOpenReviewModal={attemptId => {
                      if (!summary || summary.projectId !== openProjectId()) return;
                      changeProject(summary.projectId, { selectedAttemptId: attemptId });
                      void openCrossReview(dispatch, t, attemptId);
                    }}
                    reviewConflict={reviewConflict}
                    onDismissConflict={() =>
                      activeProjectId && changeProject(activeProjectId, { reviewConflict: null })
                    }
                    onRefreshState={() => {
                      if (openProjectId()) void refreshResults(openProjectId());
                    }}
                    summary={summary}
                    graph={graph}
                    comparison={compared.comparison}
                    evidence={evidence}
                    filter={view.filter}
                    onChangeFilter={filter => navigation.adjust({ filter })}
                    reasons={reasons}
                    onChangeReason={setReason}
                    busy={busy}
                    connected={connection === "connected"}
                    outbox={outbox}
                    onDecideReview={decisions.decide}
                    heldDecision={heldDecision}
                    onRetryOutbox={decisions.retry}
                    onLoadEvidence={id => void navigation.loadEvidence(summary?.projectId, id)}
                    onDecideObjection={(revId, objId, status, reason, resolvedByAttempt) =>
                      graph &&
                      void decisions.decideObjection(graph.projectId, revId, objId, status, reason, resolvedByAttempt)
                    }
                    workspaceFiles={files}
                    selectedFile={selectedFile}
                    onReadFile={rel => void dispatch(({ client, projectId }) => readFile(client, projectId, rel))}
                    gitStatus={gitStatus}
                    diffResult={diff}
                    projectTrusted={activeProjectTrusted}
                    onSetProjectTrust={async trusted => {
                      await handleSetProjectTrust(trusted);
                    }}
                    notebook={notebook}
                    onRefreshWorkspace={() => void refreshWorkspace()}
                    onInsertDiffComment={(filePath, lineNum, lineText, meta) => {
                      const tag = meta ? ` (${meta.revision}, ${meta.side} L${lineNum})` : ` L${lineNum}`;
                      const snippet = `<file path="${filePath}"/>${tag}: \`${lineText.trim().slice(0, 80)}\`\n`;
                      composer.setPrompt(prev => (prev ? `${prev}\n${snippet}` : snippet));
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
            height={panels.sizes.bottom}
            isOverlay={isShort}
            resizing={panels.dragging === "bottom"}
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
            onStartResize={e => panels.startDrag("bottom", e)}
            onNudgeHeight={delta => panels.nudge("bottom", delta)}
            onResetHeight={() => panels.resetPanel("bottom")}
            terminalId={terminalId}
            terminalChunks={terminal.chunks}
            terminalOutput={terminal.output}
            onOpenTerminal={() => void handleOpenTerminal()}
            onCloseTerminal={() => void handleCloseTerminal()}
            onSendTerminal={cmd => void handleSendTerminal(cmd)}
            onResizeTerminal={handleResizeTerminal}
            wireRecords={wire}
            runOutputs={runOutputs}
            logState={logState}
            showBenchControls={probeMode}
            onRunLoad={() => void startLogJob().catch(err => setAlert((err as Error).message))}
            onCancelLoad={() => void cancelLogJob().catch(err => setAlert((err as Error).message))}
          />
        </>
      )}

      <ReviewDispatchModal
        locale={locale}
        open={packet !== null}
        projectName={projectLabel}
        preview={packet?.preview ?? null}
        loadingPreview={packet?.preview === null}
        harnesses={harnesses}
        probeMap={probeMap}
        modelsByProfile={modelsByProfile}
        reviewerHarness={reviewerHarness}
        reviewerModelPin={reviewerModelPin}
        busy={busy}
        onChangeReviewerHarness={id => {
          setAgents({ reviewerHarness: id });
          void agents.updateConfig({ reviewerHarness: id }).catch(() => {});
        }}
        onChangeReviewerModelPin={pin => {
          setAgents({ reviewerModelPin: pin });
          void agents.updateConfig({ reviewerModelPin: pin.trim() || null }).catch(() => {});
        }}
        onLoadModels={id => agents.loadModels(id, false)}
        onConfirm={() => void confirmReview()}
        onClose={() => activeProjectId && changeProject(activeProjectId, { packet: null })}
      />

      <Palette commands={commands} preferences={preferences} openImport={openImport} />

      <CustomAgent agents={agents} locale={locale} />
    </div>
  );
}
