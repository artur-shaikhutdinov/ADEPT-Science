import { create } from "zustand";
import type { InboxItem } from "../../../../packages/contracts/src/index.ts";
import { ScientificSelectionManager, type ScientificSelection } from "../lib/scientificSelection.ts";
import { openData, useProjectData } from "./projectData.ts";

type Compare = NonNullable<ScientificSelection["compare"]>;

type Navigation = {
  /** What the user has typed above the list of attempts. */
  filter: string;
  graphView: ScientificSelection["graphView"];
  graphDepth: NonNullable<ScientificSelection["graphDepth"]>;
  graphFullscreen: boolean;
  focusedNodeId: string | null;
  compareMode: Compare["mode"];
  /** What the workspace has to show again. `keepThread`: without a change of the chat. */
  deskRestore: { target: ScientificSelection; keepThread?: boolean } | null;
  /** A manuscript from Needs You that the workspace has to open. */
  paperTask: InboxItem | null;
  /** Goes up when the scientific controls have to take their restored view. */
  scienceEpoch: number;
  /** Goes up when the history has changed, so that Back and Forward are drawn again. */
  version: number;
};

/** How the window shows the results. Back and Forward bring it back together with what was selected. */
export const useNavigation = create<Navigation>(() => ({
  filter: "",
  graphView: undefined,
  graphDepth: 2,
  graphFullscreen: false,
  focusedNodeId: null,
  compareMode: "overlay",
  deskRestore: null,
  paperTask: null,
  scienceEpoch: 0,
  version: 0,
}));

/** The history of the window, for all projects. */
export const selection = new ScientificSelectionManager();

export const historyChanged = () => useNavigation.setState(({ version }) => ({ version: version + 1 }));

/** What the history keeps of the view, as it is now. */
export function shownView() {
  const { filter, graphDepth, graphView, graphFullscreen, focusedNodeId, compareMode } = useNavigation.getState();
  const { leftId, rightId } = openData(useProjectData.getState()).compared;
  return {
    filter,
    graphDepth,
    graphView,
    graphFullscreen,
    focusedNodeId,
    compare: leftId && rightId ? { leftAttemptId: leftId, rightAttemptId: rightId, mode: compareMode } : undefined,
  } satisfies Partial<ScientificSelection>;
}

/** Another project comes on the screen: its graph begins with the overview. */
export const forgetGraphView = () => useNavigation.setState({ graphView: undefined, focusedNodeId: null });
