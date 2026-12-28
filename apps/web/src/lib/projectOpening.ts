import type { HostRecentProject, SampleKind } from "../../../../packages/contracts/src/browser.ts";
import type { Translate } from "../i18n/index.ts";
import { dropOtherBanners, setAlert, setNotice } from "../store/banners.ts";
import type { Chats } from "../store/chats.ts";
import { forgetGraphView, selection } from "../store/navigation.ts";
import { setProjectTrust } from "../store/projectCommands.ts";
import { openProjectId, useProjectData } from "../store/projectData.ts";
import { loadProjectList, useProjectList } from "../store/projectList.ts";
import { endTerminalStream, followTerminal, readWorkspace } from "../store/projectQueries.ts";
import { useAppStore } from "../store/useAppStore.ts";
import { ClientRpcError, type WsTransportClient } from "../transport/client.ts";
import type { DecisionCommands } from "./decisionCommands.ts";
import { quiet, type Dispatcher, type HostCommand } from "./dispatcher.ts";
import { errorText } from "./errorText.ts";
import { isConnectionLost, logError } from "./logError.ts";
import { formatProjectDisplayName } from "./projectDisplay.ts";
import { openFailureText } from "./projectFailures.ts";
import { newProgressId, parseSampleProgress, type SampleOpening } from "./sampleProgress.ts";
import type { ThreadSessionRegistry } from "./sessionRegistry.ts";

export type ProjectCommands = ReturnType<typeof createProjectCommands>;

/** Brings projects and samples into the window, and closes them. */
export function createProjectCommands(
  to: Dispatcher & {
    client: () => Pick<WsTransportClient, "request" | "onEvent"> | null;
    t: Translate;
    registry: ThreadSessionRegistry;
    chats: Chats;
    decisions: Pick<DecisionCommands, "dropForSwitch" | "dropForClosed" | "isHolding" | "refreshOutbox">;
    refreshResults: (projectId: string) => Promise<void>;
    refreshInbox: () => Promise<void>;
    /** The user chooses a folder. */
    pickFolder: () => Promise<string | null>;
  },
) {
  const { dispatch, dispatchHost, t, registry, chats, decisions, refreshResults, refreshInbox } = to;

  // Counts project loads. A newer load makes the earlier one stale, also when both are for the same project.
  let lastLoad = 0;
  /** Rejects if the project cannot be loaded. */
  const load = async (projectId: string) => {
    decisions.dropForSwitch(projectId);
    const client = to.client();
    if (!client) return;
    const current = ++lastLoad;
    const stale = () => lastLoad !== current;
    const prevPid = openProjectId();
    if (prevPid) {
      const prevSubs = useAppStore.getState().getSlice(prevPid).activeStreamIds;
      if (prevSubs.length > 0) {
        await Promise.all(
          prevSubs.map(sid =>
            client.request("journal.unsubscribe", { streamId: sid }, { projectId: prevPid }).catch(() => {
              // The window leaves out what still comes of this stream.
            }),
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
        void client.request("journal.unsubscribe", { streamId }, { projectId }).catch(() => {
          // The window leaves out what still comes of this stream.
        });
        return;
      }
      const { getSlice, setProjectStreamIds } = useAppStore.getState();
      setProjectStreamIds(projectId, [...getSlice(projectId).activeStreamIds, streamId]);
    };
    if (prevPid !== projectId) {
      forgetGraphView();
    }
    const terminalStream = prevPid && useProjectData.getState().of(prevPid).terminal.streamId;
    if (terminalStream) void endTerminalStream(client, prevPid, terminalStream);
    useProjectData.getState().openProject(projectId);
    // The Diff tab asks only when it is chosen. It is open already, and has nothing of this project, or something old.
    if (prevPid !== projectId && useAppStore.getState().inspectorTab === "diff") {
      void dispatch(({ client }) => readWorkspace(client, projectId), { project: projectId, ...quiet });
    }
    void dispatch(({ client }) => followTerminal(client, projectId), { project: projectId });
    selection.invalidateProject(projectId);
    dropOtherBanners(projectId);

    const after = useProjectData.getState().of(projectId).sequence;
    const sub = await client.request(
      "journal.subscribe",
      { afterSequence: after, includeSnapshot: true },
      { projectId },
    );
    keepStream(sub);
    if (stale()) return;
    if (sub.snapshot)
      useProjectData.getState().change(projectId, { summary: sub.snapshot, sequence: sub.snapshot.sequence });
    const asked = useAppStore.getState().askThreads();
    // In this order: a turn that ends in between is running for the first and has its answer in the second.
    const subscribed = client.request("harness.events.subscribe", {}, { projectId }).then(
      sub => {
        keepStream(sub);
        // Now, since its events come right after it.
        if (stale()) return;
        registry.takeRunningTurns(projectId, sub.runningTurns ?? []);
        useProjectData.getState().change(projectId, {
          queue: sub.queuedTurns ?? [],
          chatsNotSaved: sub.chatsNotSaved ?? null,
        });
      },
      err => logError("The turns of the project do not show while they run", err),
    );
    const listed = client.request("thread.list", {}, { projectId }).then(
      res => ({ threads: res.threads, failed: null }),
      err => ({ threads: null, failed: (err as Error).message }),
    );
    const showThreads = async () => {
      const [{ threads, failed }] = await Promise.all([listed, subscribed]);
      if (stale()) return;
      useAppStore.getState().setLoadedThreads(projectId, asked, threads && chats.fromHost(projectId, threads));
      if (failed !== null) setAlert(t("center.threadsLoadFailed", { message: failed }), projectId);
      chats.settleTurns(projectId, threads ?? []);
    };
    await Promise.all([
      showThreads(),
      client.request("harness.wire.subscribe", {}, { projectId }).then(keepStream, err => {
        logError("Raw Wire gets nothing", err);
      }),
      refreshResults(projectId),
      decisions.refreshOutbox(projectId),
    ]);
  };

  /**
   * Shows a project of the list. Resolves with false if it could not be loaded: the user knows that then, unless they have
   * chosen another project meanwhile, or the connection is lost and the next one loads it.
   */
  const open = async (projectId: string): Promise<boolean> => {
    try {
      await load(projectId);
      return true;
    } catch (err) {
      if (openProjectId() !== projectId || isConnectionLost(err)) logError("The project was not opened", err);
      else {
        const { projects } = useProjectList.getState();
        const root = projects.find(p => p.projectId === projectId)?.root;
        const name = root ? formatProjectDisplayName(t, root, projects) : projectId;
        setAlert(t("notice.projectNotOpened", { name, message: errorText(err) }), projectId);
      }
      return false;
    }
  };

  // UX-01 (#80): samples that became ready while the user was elsewhere. Selecting one (rail, recent list or the notice)
  // runs the rest of its open, e.g. the oscillator's guided card, instead of a bare subscribe.
  const pendingSampleLoads = new Map<string, (projectId: string) => Promise<void>>();
  const select = async (projectId: string): Promise<boolean> => {
    const pending = pendingSampleLoads.get(projectId);
    if (!pending) return open(projectId);
    pendingSampleLoads.delete(projectId);
    try {
      await pending(projectId);
      return true;
    } catch (err) {
      setAlert((err as Error).message);
      return false;
    }
  };

  const openFolder = async () => {
    if (!to.client()) return;
    const picked = await to.pickFolder();
    if (!picked) return;
    decisions.dropForSwitch(null);
    await dispatchHost(async ({ send }) => load((await send("host.projects.open", { root: picked })).projectId), {
      error: err => openFailureText(t, err, picked),
    });
  };

  const refreshProjectList = async () => {
    const client = to.client();
    if (!client) return;
    try {
      await loadProjectList(client);
    } catch {
      // The next refresh picks the list up again.
    }
  };

  /** Welcome recents (FUN-03): select an open project, or reopen a closed one without creating anything. */
  const openRecent = async (entry: HostRecentProject) => {
    if (!entry.available) return;
    if (entry.isOpen) {
      // A sample that became ready in the background still finishes its open here (UX-01).
      await select(entry.projectId);
      return;
    }
    // Closed samples reopen like their tutorial card: one open at a time, with progress (UX-01).
    if (entry.sampleKind === "oscillator") {
      await openOscillator();
      return;
    }
    if (entry.sampleKind) {
      await openGallery(entry.sampleKind);
      await refreshProjectList();
      return;
    }
    const { root, projectId: expectedProjectId } = entry;
    const reopen = async ({ send }: HostCommand) => {
      const opened = await send("host.projects.open", { root, mustExist: true, expectedProjectId });
      await load(opened.projectId);
    };
    const error = (err: unknown) => {
      void refreshProjectList();
      return openFailureText(t, err, root);
    };
    await dispatchHost(reopen, { error });
  };

  /** Projects panel "Close project" (FUN-03): the host refuses while the project has active work (ATTEMPT_ACTIVE). */
  const close = async (projectId: string) => {
    const client = to.client();
    if (!client) return;
    const isBusy = (err: unknown) => err instanceof ClientRpcError && err.failure.code === "ATTEMPT_ACTIVE";
    const closed = await dispatchHost(({ send }) => send("host.projects.close", { projectId }).then(() => true), {
      error: err => (isBusy(err) ? t("notice.projectBusy") : (err as Error).message),
    });
    if (!closed) return;
    decisions.dropForClosed(projectId);
    useAppStore.getState().setProjectStreamIds(projectId, []);
    useProjectData.getState().forgetProject(projectId);
    // A sample closed before it was selected reopens through host.sample.open, not a stale pending load (UX-01).
    pendingSampleLoads.delete(projectId);
    const list = await loadProjectList(client).catch(err => {
      logError("The list of projects was not read", err);
      return null;
    });
    if (openProjectId() !== projectId) return;
    const next = list?.projects?.[0]?.projectId;
    if (next) {
      await select(next);
    } else {
      // It may still be loading.
      lastLoad++;
      useProjectData.getState().leaveProject();
    }
  };

  const setSampleOpening = (change: (opening: SampleOpening) => SampleOpening) =>
    useProjectList.setState(({ sampleOpening }) => ({ sampleOpening: sampleOpening && change(sampleOpening) }));
  /**
   * UX-01 (#80): opens a tutorial sample with progress on its card. One at a time; a second click does nothing. Only the
   * host.sample.open result means ready: progress frames just update the stage text. `show` brings it into the window,
   * unless the user opened another project or has a review decision on hold by then (both stay usable while it opens):
   * then the sample is only listed and `show` waits until the user selects it. A held decision is dropped only by the
   * switch itself (`load` inside `show`), never by the click, since the open may end without a switch.
   */
  const openSample = async (kind: SampleKind, show: (projectId: string) => Promise<void>) => {
    const client = to.client();
    if (!client || useProjectList.getState().sampleOpening) return;
    const progressId = newProgressId();
    useProjectList.setState({ sampleOpening: { kind, progress: null, loading: false, startedAt: Date.now() } });
    setAlert("");
    const startedIn = openProjectId();
    const off = client.onEvent(frame => {
      const progress = parseSampleProgress(frame, progressId);
      if (progress) setSampleOpening(prev => (prev.kind === kind && !prev.loading ? { ...prev, progress } : prev));
    });
    try {
      const opened = await client.request("host.sample.open", { kind, progressId });
      off();
      const switchedAway = openProjectId() !== startedIn && openProjectId() !== opened.projectId;
      if (switchedAway || decisions.isHolding()) {
        pendingSampleLoads.set(opened.projectId, show);
        await loadProjectList(client);
        setNotice(t("welcome.sampleReadyBackground"), null, {
          label: t("welcome.sampleOpenNow"),
          testId: "notice-open-sample",
          run: () => {
            setNotice("");
            void select(opened.projectId);
          },
        });
        return;
      }
      pendingSampleLoads.delete(opened.projectId);
      setSampleOpening(prev => ({ ...prev, loading: true }));
      await show(opened.projectId);
    } catch (err) {
      setAlert((err as Error).message);
    } finally {
      off();
      useProjectList.setState({ sampleOpening: null });
    }
  };

  const openGallery = (kind: "gallery" | "manuscript") =>
    openSample(kind, async projectId => {
      await load(projectId);
      await refreshResults(projectId);
      useAppStore.getState().setRightRailOpen(true);
    });

  const openOscillator = () =>
    openSample("oscillator", async projectId => {
      await load(projectId);
      await Promise.all([refreshResults(projectId), refreshInbox()]);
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
        chats.changeItems(projectId, sampleThreadId, prev => [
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

  /** The user trusts the open project, or does not any more (#53). */
  const setTrust = (trusted: boolean) =>
    dispatch(command =>
      setProjectTrust(command, trusted, async () => {
        const client = to.client();
        if (client) await loadProjectList(client);
      }),
    );

  return { open, select, openFolder, openRecent, close, openGallery, openOscillator, setTrust };
}
