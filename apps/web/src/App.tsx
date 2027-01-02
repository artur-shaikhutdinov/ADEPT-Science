import { DeskProvider, Desk } from "./components/ScientificWorkspace.tsx";
import React from "react";
import { useShallow } from "zustand/react/shallow";
import { nextHost, resolveBootstrap, type BootstrapConfig } from "./bootstrap.ts";
import { useAgents } from "./store/agents.ts";
import { setAlert } from "./store/banners.ts";
import { showChat } from "./store/chats.ts";
import { useDecisions } from "./store/decisions.ts";
import { historyChanged, selection, useNavigation } from "./store/navigation.ts";
import { openProjectId, shownResults, useProjectData } from "./store/projectData.ts";
import { loadProjectList, useProjectList } from "./store/projectList.ts";
import { useTransferStore } from "./store/transfer.ts";
import { useAppStore } from "./store/useAppStore.ts";
import { WsTransportClient, type ConnectionState } from "./transport/client.ts";
import { Banners } from "./components/Banners.tsx";
import { ProjectTransferWizard } from "./components/ProjectTransferWizard.tsx";
import { getTransferStatus } from "./lib/transferClient.ts";
import { errorText } from "./lib/errorText.ts";
import { isConnectionLost, logError } from "./lib/logError.ts";
import { formatProjectDisplayName } from "./lib/projectDisplay.ts";
import { DecisionHoldLayer } from "./components/DecisionConfirm.tsx";
import { SampleProgressAnnounce } from "./components/SampleOpenStatus.tsx";
import { ResizeHandle } from "./components/ResizeHandle.tsx";
import { TopBar } from "./components/TopBar.tsx";
import { LayerStackProvider, LAYER_PRIORITY, useLayer } from "./hooks/useLayerStack.ts";
import { useApprovalInbox } from "./hooks/useApprovalInbox.ts";
import { useComparison } from "./hooks/useComparison.ts";
import { useComposer } from "./hooks/useComposer.ts";
import { useOpenProject } from "./hooks/useOpenProject.ts";
import { usePreferences } from "./hooks/usePreferences.ts";
import { useResizablePanels } from "./hooks/useResizablePanels.ts";
import { useRunOutput } from "./hooks/useRunOutput.ts";
import { useShortcuts } from "./hooks/useShortcuts.ts";
import { useTranslate } from "./hooks/useTranslate.ts";
import { chatTitle } from "./lib/chatTitle.ts";
import { layoutOf } from "./lib/layout.ts";
import { createSidePanels } from "./lib/sidePanels.ts";
import { createEventRouter } from "./lib/eventRouter.ts";
import { Drawer } from "./views/Drawer.tsx";
import { Inspector } from "./views/Inspector.tsx";
import { Investigate } from "./views/Investigate.tsx";
import { Palette } from "./views/Palette.tsx";
import { Rail } from "./views/Rail.tsx";
import { ReviewDialog } from "./views/ReviewDialog.tsx";
import { CustomAgent, Settings } from "./views/Settings.tsx";
import { isRefusedProject, openFailureText } from "./lib/projectFailures.ts";
import { createWindowCommands } from "./lib/windowCommands.ts";

const { change: changeProject } = useProjectData.getState();
const { setDrawerOpen, setInspectorTab, setLeftRailOpen, setPaletteOpen, setRightRailOpen } = useAppStore.getState();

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
  const { locale, theme } = preferences;

  const [connection, setConnection] = React.useState<ConnectionState>("connecting");
  const [connectionError, setConnectionError] = React.useState("");

  const { projects, sampleOpening } = useProjectList();
  const { activeProjectId, activeThreadId, activeThread } = useOpenProject();
  const { summary } = useProjectData(useShallow(shownResults));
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

  const view = useNavigation();
  const inspectorScrollRef = React.useRef<HTMLDivElement | null>(null);

  const leftRailOpen = useAppStore(s => s.leftRailOpen);
  const rightRailOpen = useAppStore(s => s.rightRailOpen);
  const viewMode = useAppStore(s => s.viewMode);
  const drawerOpen = useAppStore(s => s.drawerOpen);
  const drawerTab = useAppStore(s => s.drawerTab);
  const { held: heldDecision, returnFocusTo } = useDecisions();

  const [viewport, setViewport] = React.useState(() => ({
    w: typeof window !== "undefined" ? window.innerWidth : 1360,
    h: typeof window !== "undefined" ? window.innerHeight : 860,
  }));

  React.useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const layout = layoutOf(viewport.w, viewport.h, rightRailOpen);
  const { isNarrow, isShort, leftIsOverlay, rightIsOverlay } = layout;

  // Before the paint, so that no overlay covers the canvas for a moment.
  const [sidePanels] = React.useState(createSidePanels);
  React.useLayoutEffect(() => sidePanels.follow(layout), [isNarrow, leftIsOverlay, leftRailOpen, rightRailOpen]);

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

  const bootstrapRef = React.useRef<BootstrapConfig | null>(null);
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
  const { agents, chats, decisions, hostOrder, navigation, registry, refreshApprovals, showTurns } = commands;

  React.useEffect(() => {
    if (activeProjectId && activeThreadId && connection === "connected") void refreshApprovals(activeProjectId);
  }, [activeProjectId, activeThreadId, connection, refreshApprovals]);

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
          ...(window.adeptDesktop?.nextHost ? { nextHost } : {}),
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
          if (st === "hostStarting") registry.hostEnded();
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
            void commands.updateResults(pid);
            void decisions.refreshOutbox(pid);
          },
          approvalsChanged: pid => void refreshApprovals(pid),
          savedChat: (projectId, threadId) => client.request("thread.history", { threadId }, { projectId }),
          settleTurns: chats.settleTurns,
          showText: chats.showTurn,
          showTurns,
          queue: useProjectData.getState().showQueue,
          chatsSaving: (pid, { notSaved }) => changeProject(pid, { chatsNotSaved: notSaved }),
          wire: useProjectData.getState().addWireRecord,
          terminal: useProjectData.getState().addTerminalText,
          transferProgress: progress => useTransferStore.getState().applyProgress(progress),
        });
        client.onEvent(ev => {
          if (mounted) routeEvent(ev);
        });

        const syncAfterConnect = async () => {
          const { connection } = hostOrder;
          const [inboxSub, cfgSub] = await Promise.all([
            client.request("host.inbox.subscribe"),
            client
              .request("host.config.subscribe")
              .then(sub => {
                // Now, not after the slower answers: until then the composer does not know the ceiling.
                agents.applyConfig(sub.config, connection);
                return sub;
              })
              .catch(err => {
                logError("The settings were not read", err);
                return null;
              }),
            agents.loadAgents(client),
            agents.loadKeychain(client).catch(err => logError("The keys were not read", err)),
            agents.loadDiagnostics(client).catch(err => logError("The checks of the agents were not read", err)),
            client
              .request("host.info")
              .then(({ hostDir }) => useAgents.setState({ hostDir }))
              .catch(err => logError("The folder of the host was not read", err)),
          ]);
          if (!mounted) return;
          if (hostOrder.takesInbox(inboxSub, connection)) setInbox(inboxSub.items);
          await agents.takeFirstSettings(client, cfgSub, connection);

          composer.keepKnownAgent(useAgents.getState().harnesses);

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
            // One may have been decided between the loss of the connection and the new subscription.
            if (mounted) await refreshApprovals(targetProjectId);
          }

          // Reconnect to any in-flight host transfer after view/tab reload or reconnect.
          void getTransferStatus(client)
            .then(status => {
              if (!mounted) return;
              const running = status.operations.find(o => o.state === "running" || o.state === "queued");
              if (running) useTransferStore.getState().applyProgress(running);
            })
            .catch(() => {
              // Older hosts or transient status lookup errors do not block startup.
            });
        };

        client.onReconnect(() => {
          syncAfterConnect().catch(err => {
            if (!isConnectionLost(err)) setAlert(errorText(t, err), null);
          });
        });

        await client.connect();
        if (!mounted) return;
        await syncAfterConnect();
      } catch (err) {
        if (!mounted || clientRef.current?.getState() === "foreignHost") return;
        setConnection("reconnecting");
        setConnectionError(errorText(t, err));
      }
    }

    void init();
    return () => {
      mounted = false;
      clientRef.current?.close();
    };
  }, []);

  useComparison(clientRef, t);

  // Subscribe to Desktop `.adept` OS file-open / second-instance events and pull any cold-launch archive.
  React.useEffect(() => {
    const off = window.adeptDesktop?.onArchiveOpen?.(payload => {
      useTransferStore.getState().openImport(payload);
    });
    void window.adeptDesktop?.transferPendingOpen?.().then(pending => {
      if (pending) useTransferStore.getState().openImport(pending);
    });
    return () => {
      off?.();
    };
  }, []);

  const [importSignal, beginImport] = React.useState(0);
  const openImport = () => {
    setRightRailOpen(true);
    setInspectorTab("evidence");
    beginImport(n => n + 1);
  };

  const activeProject = projects.find(p => p.projectId === activeProjectId);
  const projectLabel = activeProject ? formatProjectDisplayName(t, activeProject.root, projects) : "";

  // After a restart, populate missing external dataset items for read-only EXTERNAL_DATA_MISSING projects.
  React.useEffect(() => {
    const client = clientRef.current;
    if (
      !client ||
      connection !== "connected" ||
      !activeProjectId ||
      !activeProject?.readOnly ||
      activeProject.readOnlyReason !== "EXTERNAL_DATA_MISSING"
    ) {
      return;
    }
    const existing = useTransferStore.getState().missingExternalByProject[activeProjectId];
    if (existing && existing.length > 0) return;
    let alive = true;
    void client
      .request("dataset.list", {}, { projectId: activeProjectId })
      .then(list => {
        if (!alive) return;
        const external = list
          .filter(d => !d.packaged)
          .map(d => ({
            datasetId: d.datasetId,
            revision: d.revision,
            digest: d.digest,
            bytes: String(d.bytes),
            label: d.label || d.datasetId,
            affectedResultIds: [],
          }));
        if (external.length > 0) {
          useTransferStore.getState().rememberMissingExternal(activeProjectId, external);
        }
      })
      .catch(() => {
        // Banner still renders read-only guidance even if dataset list lookup fails.
      });
    return () => {
      alive = false;
    };
  }, [connection, activeProjectId, activeProject?.readOnly, activeProject?.readOnlyReason]);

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
            threadTitle={activeThread ? chatTitle(t, activeThread) : ""}
            sequence={summary?.sequence ?? null}
            leftRailOpen={leftRailOpen}
            rightRailOpen={rightRailOpen}
            compactMode={isNarrow}
            pendingApprovalCount={pendingApprovalCount}
            projectTrusted={activeProject?.trusted}
            projectReadOnly={activeProject?.readOnly}
            onInspectTrust={() => {
              setRightRailOpen(true);
              navigation.selectTab("diff");
              void commands.refreshWorkspace();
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
            dismissNarrowHint={sidePanels.dismissHint}
            onStartHost={() => void clientRef.current?.startHost()}
            onRefreshAfterRebind={async () => {
              const c = clientRef.current;
              if (!c) return;
              await loadProjectList(c);
              if (activeProjectId) await commands.refreshResults(activeProjectId);
            }}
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
              if (activeProjectId && tid !== activeThreadId) showChat(activeProjectId, tid);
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
                  <Rail
                    commands={commands}
                    preferences={preferences}
                    connected={connection === "connected"}
                    inbox={inbox}
                    width={panels.sizes.left}
                    leftIsOverlay={leftIsOverlay}
                    isNarrow={isNarrow}
                  />
                  {!leftIsOverlay && <ResizeHandle side="left" panels={panels} t={t} />}
                </>
              )}

              <Desk>
                <Investigate
                  commands={commands}
                  preferences={preferences}
                  composer={composer}
                  connected={connection === "connected"}
                  inbox={inbox}
                  openImport={openImport}
                />
              </Desk>
              {rightRailOpen && (
                <>
                  {!rightIsOverlay && <ResizeHandle side="right" panels={panels} t={t} />}
                  <Inspector
                    commands={commands}
                    client={clientRef.current}
                    locale={locale}
                    connected={connection === "connected"}
                    importSignal={importSignal}
                    width={panels.sizes.right}
                    rightIsOverlay={rightIsOverlay}
                    isNarrow={isNarrow}
                    scrollRef={inspectorScrollRef}
                    quote={snippet => composer.setPrompt(prev => (prev ? `${prev}\n${snippet}` : snippet))}
                  />
                </>
              )}
            </div>
          </DeskProvider>
          <Drawer
            dispatch={commands.dispatch}
            preferences={preferences}
            panels={panels}
            isShort={isShort}
            isNarrow={isNarrow}
            runOutputs={runOutputs}
          />
        </>
      )}

      <ReviewDialog commands={commands} locale={locale} projectLabel={projectLabel} />

      <Palette commands={commands} preferences={preferences} openImport={openImport} />

      <CustomAgent agents={agents} locale={locale} />

      <ProjectTransferWizard
        locale={locale}
        client={clientRef.current}
        bootstrap={bootstrapRef.current}
        activeProjectId={activeProjectId}
        onOpenRestoredProject={async projectId => {
          const c = clientRef.current;
          if (c) await loadProjectList(c);
          await commands.projects.open(projectId);
        }}
        onRefreshProjects={async () => {
          const c = clientRef.current;
          if (c) await loadProjectList(c);
        }}
      />
    </div>
  );
}
