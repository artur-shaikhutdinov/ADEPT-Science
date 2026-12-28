import type { InspectorTab } from "../components/RightInspector.tsx";
import { historyChanged, selection, shownView, useNavigation } from "../store/navigation.ts";
import { openData, openProjectId, shownResults, useProjectData } from "../store/projectData.ts";
import { isOpenInHost } from "../store/projectList.ts";
import { chooseCompared, readEvidence } from "../store/projectQueries.ts";
import { useAppStore } from "../store/useAppStore.ts";
import type { Dispatcher } from "./dispatcher.ts";
import { captureScienceViews, restoreScienceViews, type ScientificSelection } from "./scientificSelection.ts";

/** What the commands need of the page. */
export type NavigationPage = {
  scrollTop: () => number;
  /** In the next frame, when what is shown has its height. */
  scrollTo: (top: number) => void;
  /** In the next frame too. */
  focus: (testId: string) => void;
  width: () => number;
};

export type NavigationCommands = ReturnType<typeof createNavigationCommands>;

/** The inspector, what is selected in it, and Back and Forward. */
export function createNavigationCommands(to: {
  dispatch: Dispatcher["dispatch"];
  /** Resolves with false if it could not be opened. The user knows that already. */
  openProject: (projectId: string) => Promise<boolean>;
  page: NavigationPage;
}) {
  const { page } = to;
  const { change } = useProjectData.getState();
  const { setInspectorTab, setRightRailOpen } = useAppStore.getState();
  const changeView = useNavigation.setState;

  /** What is shown now stays in the history, and `next` comes after it. */
  const goTo = (next: Omit<ScientificSelection, "threadId">) => {
    selection.updateCurrent({ scienceViews: captureScienceViews() });
    restoreScienceViews();
    const threadId = useAppStore.getState().getSlice(next.projectId).activeThreadId;
    selection.select({ ...next, threadId, ...shownView() });
    selection.saveToStorage();
    historyChanged();
  };

  /**
   * Shows an attempt of `projectId`, unless another project is open by now. Resolves with false if the user has chosen
   * something else before it was there.
   */
  const loadEvidence = async (
    projectId: string | null | undefined,
    attemptId: string,
    opts: { pushHistory?: boolean; targetTab?: InspectorTab; preserveScroll?: boolean } = {},
  ) => {
    const { pushHistory = true, targetTab = "evidence", preserveScroll = false } = opts;
    const pid = openProjectId();
    if (!pid || projectId !== pid) return false;
    change(pid, { selectedAttemptId: attemptId });
    setRightRailOpen(true);
    setInspectorTab(targetTab);
    if (pushHistory) {
      goTo({ projectId: pid, objectKind: "attempt", objectId: attemptId, inspectorTab: targetTab, scrollPosition: 0 });
    }
    const shown = await to.dispatch(({ client }) => readEvidence(client, selection, pid, attemptId));
    if (shown && !preserveScroll) page.scrollTo(0);
    return shown;
  };

  const restore = async (sel: ScientificSelection | null) => {
    if (!sel) return;
    historyChanged();
    if (sel.projectId !== openProjectId()) {
      if (!(await to.openProject(sel.projectId))) return;
      // The user chose another project while this one was loading.
      if (sel.projectId !== openProjectId()) return;
    }
    restoreScienceViews(sel.scienceViews);
    changeView(({ scienceEpoch }) => ({
      deskRestore: { target: sel },
      scienceEpoch: scienceEpoch + 1,
      graphView: sel.graphView,
      graphFullscreen: Boolean(sel.graphFullscreen),
      focusedNodeId: sel.focusedNodeId ?? null,
      ...(sel.filter !== undefined ? { filter: sel.filter } : {}),
      ...(sel.graphDepth !== undefined ? { graphDepth: sel.graphDepth } : {}),
      ...(sel.compare ? { compareMode: sel.compare.mode } : {}),
    }));
    if (sel.compare) {
      const { leftAttemptId: leftId, rightAttemptId: rightId } = sel.compare;
      change(sel.projectId, ({ compared }) => ({ compared: { ...compared, leftId, rightId } }));
    }
    setRightRailOpen(!sel.workspaceTab || page.width() >= 1280);
    setInspectorTab(sel.inspectorTab);
    if (sel.workspaceTab) return;
    if (["attempt", "compare", "graph"].includes(sel.objectKind) && sel.objectId && sel.objectId !== "root") {
      const shown = await loadEvidence(sel.projectId, sel.objectId, {
        pushHistory: false,
        targetTab: sel.inspectorTab,
        preserveScroll: true,
      });
      if (shown === false) return;
    }
    if (sel.scrollPosition !== undefined) page.scrollTo(sel.scrollPosition);
    if (sel.focusTestId) page.focus(sel.focusTestId);
  };

  /** The pair that is compared, and how: also in the entry of the history that is shown. */
  const keepCompared = () => {
    const { leftId, rightId } = openData(useProjectData.getState()).compared;
    const mode = useNavigation.getState().compareMode;
    selection.updateCurrent({ compare: { leftAttemptId: leftId, rightAttemptId: rightId, mode } });
  };

  return {
    loadEvidence,

    selectTab: (tab: InspectorTab) => {
      const pid = openProjectId();
      setInspectorTab(tab);
      if (!pid) return;
      goTo({
        projectId: pid,
        objectKind: tab === "graph" ? "graph" : tab === "notebook" ? "notebook" : "attempt",
        objectId: openData(useProjectData.getState()).selectedAttemptId || "root",
        inspectorTab: tab,
        scrollPosition: page.scrollTop(),
      });
    },

    selectAttemptFromGraph: (attemptId: string) => {
      const { graph } = shownResults(useProjectData.getState());
      if (!graph || graph.projectId !== openProjectId()) return;
      // Snapshot current graph context BEFORE navigating to the clicked attempt's evidence
      const { compare: _, ...view } = shownView();
      selection.updateCurrent({ inspectorTab: "graph", ...view, scrollPosition: page.scrollTop() });
      changeView({ graphFullscreen: false });
      void loadEvidence(graph.projectId, attemptId);
    },

    /** Another part of the graph is a step in the history of its own. */
    showGraphView: (graphView: ScientificSelection["graphView"]) => {
      changeView({ graphView });
      const current = selection.getCurrent();
      if (!current || current.projectId !== openProjectId()) return;
      const { graphDepth, graphFullscreen, focusedNodeId } = useNavigation.getState();
      selection.select({
        ...current,
        inspectorTab: "graph",
        graphView,
        graphDepth,
        graphFullscreen,
        focusedNodeId,
        scrollPosition: page.scrollTop(),
      });
      selection.saveToStorage();
      historyChanged();
    },

    /** Changes the view without a step in the history. */
    adjust: (
      view: Partial<Pick<ScientificSelection, "graphDepth" | "graphFullscreen" | "focusedNodeId" | "filter">>,
    ) => {
      changeView(view);
      selection.updateCurrent(view);
    },

    compare: (pair: Parameters<typeof chooseCompared>[0]) => {
      if (chooseCompared(pair)) keepCompared();
    },
    setCompareMode: (compareMode: "overlay" | "side-by-side") => {
      changeView({ compareMode });
      keepCompared();
    },

    back: () => {
      selection.updateCurrent({ scienceViews: captureScienceViews() });
      void restore(selection.back(sel => isOpenInHost(sel.projectId)));
    },
    forward: () => {
      selection.updateCurrent({ scienceViews: captureScienceViews() });
      void restore(selection.forward(sel => isOpenInHost(sel.projectId)));
    },
  };
}
