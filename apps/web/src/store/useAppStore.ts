import { create } from "zustand";
import type { ProposedPlan, ResearchThread, ThreadMessageItem } from "../../../../packages/contracts/src/browser.ts";
import type { DrawerTab } from "../components/BottomDrawer.tsx";
import type { InspectorTab } from "../components/RightInspector.tsx";
import type { SettingsTab } from "../components/SettingsView.tsx";
import { AnswerOrder } from "../lib/hostState.ts";
import { loadPanelsOpen } from "../lib/panelsOpen.ts";
import type { ActiveTurnRecord } from "../lib/sessionRegistry.ts";

export type ProjectUiSlice = {
  threads: ResearchThread[];
  /** The host has answered with the chats once, or has failed to. */
  loaded: boolean;
  activeThreadId: string | null;
  draftStash: string[];
  promptHistory: string[];
  plans: ProposedPlan[];
  activeStreamIds: string[];
  undoArchived: { threadId: string; title: string; prevTriage: ResearchThread["triage"] } | null;
};

const ACTIVE_THREAD_STORAGE_KEY = "adept.activeThreadByProject.v1";

function loadActiveThreadMap(): Record<string, string> {
  try {
    if (typeof window === "undefined") return {};
    const raw = window.localStorage.getItem(ACTIVE_THREAD_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function saveActiveThreadId(projectId: string, threadId: string | null): void {
  try {
    if (typeof window === "undefined") return;
    const map = loadActiveThreadMap();
    if (threadId) {
      map[projectId] = threadId;
    } else {
      delete map[projectId];
    }
    window.localStorage.setItem(ACTIVE_THREAD_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // The next window opens another chat of the project first.
  }
}

function pickDefaultThreadId(threads: ResearchThread[]): string | null {
  if (threads.length === 0) return null;
  const nonSettled = threads.find(th => th.triage !== "settled");
  return (nonSettled ?? threads[0]).threadId;
}

function emptySlice(): ProjectUiSlice {
  return {
    threads: [],
    loaded: false,
    activeThreadId: null,
    draftStash: [],
    promptHistory: [],
    plans: [],
    activeStreamIds: [],
    undoArchived: null,
  };
}

type AppUiState = {
  leftRailOpen: boolean;
  rightRailOpen: boolean;
  /** The window became too narrow for the side panels, and the user does not know yet why they closed. */
  narrowHint: boolean;
  viewMode: "workspace" | "settings";
  settingsTab: SettingsTab;
  drawerOpen: boolean;
  drawerTab: DrawerTab;
  inspectorTab: InspectorTab;
  paletteOpen: boolean;
  customAcpModalOpen: boolean;
  /** Quick checks, a cross review or a decision is on its way. */
  busy: boolean;
  /** The turns that are running, by chat (`makeThreadKey`). */
  activeTurns: Record<string, ActiveTurnRecord>;
  /**
   * The chats (`makeThreadKey`) with a message by queue or steer that the host does not have yet: it waits for the agent to
   * start, or for the answer of the host. Until then its text stays in the composer.
   */
  followUps: Record<string, "starting" | "sending">;
  threadSearchOpen: boolean;
  threadSearchQuery: string;
  /** False when the browser did not take the text of the composer: it is lost with the window. */
  draftsSaved: boolean;
  byProject: Record<string, ProjectUiSlice>;

  setLeftRailOpen: (v: boolean | ((p: boolean) => boolean)) => void;
  setRightRailOpen: (v: boolean | ((p: boolean) => boolean)) => void;
  setNarrowHint: (shown: boolean) => void;
  setViewMode: (mode: "workspace" | "settings") => void;
  setSettingsTab: (tab: SettingsTab) => void;
  setDrawerOpen: (v: boolean | ((p: boolean) => boolean)) => void;
  setDrawerTab: (tab: DrawerTab) => void;
  setInspectorTab: (tab: InspectorTab) => void;
  setPaletteOpen: (v: boolean | ((p: boolean) => boolean)) => void;
  setCustomAcpModalOpen: (v: boolean) => void;
  setBusy: (busy: boolean) => void;
  setFollowUp: (chatKey: string, state: "starting" | "sending" | null) => void;
  setThreadSearchOpen: (v: boolean | ((p: boolean) => boolean)) => void;
  setThreadSearchQuery: (q: string) => void;
  setDraftsSaved: (saved: boolean) => void;

  getSlice: (projectId: string | null) => ProjectUiSlice;
  /** After a change of the user. What it changes is newer than a list that is being loaded. */
  setProjectThreads: (projectId: string, threads: ResearchThread[], activeThreadId?: string | null) => void;
  /** Call this when `thread.list` is sent; the number is for `setLoadedThreads`. */
  askThreads: () => number;
  /**
   * Shows the answer of `thread.list`, but keeps the chats that changed since it was asked for. Null: the request failed,
   * which says nothing about the chats, so all stay as they are. Returns what it shows.
   */
  setLoadedThreads: (projectId: string, asked: number, answer: ResearchThread[] | null) => ResearchThread[];
  setActiveThreadId: (projectId: string, threadId: string | null) => void;
  updateActiveThreadItems: (
    projectId: string,
    updater: (prev: ThreadMessageItem[]) => ThreadMessageItem[],
  ) => ThreadMessageItem[];
  updateThreadItemsById: (
    projectId: string,
    threadId: string,
    updater: (prev: ThreadMessageItem[]) => ThreadMessageItem[],
  ) => ThreadMessageItem[];
  setProjectStreamIds: (projectId: string, streamIds: string[]) => void;
  /** The project of a journal, agent or wire stream of this window. Undefined for one that it has ended or refused. */
  projectOfStream: (streamId: string) => string | undefined;
  stashDraft: (projectId: string, draft: string) => void;
  popDraft: (projectId: string, index: number) => string;
  pushPromptHistory: (projectId: string, prompt: string) => void;
  upsertPlan: (projectId: string, plan: ProposedPlan) => void;
  setUndoArchived: (projectId: string, info: ProjectUiSlice["undoArchived"]) => void;
};

/** The project with these chats. Without `activeThreadId` the active one stays, if it is among them. */
function withThreads(
  s: AppUiState,
  projectId: string,
  threads: ResearchThread[],
  activeThreadId?: string | null,
): Pick<AppUiState, "byProject"> {
  const prev = s.byProject[projectId] ?? emptySlice();
  const savedMap = loadActiveThreadMap();
  const savedTid = savedMap[projectId];
  let nextActive: string | null;
  if (activeThreadId !== undefined) {
    nextActive = activeThreadId;
  } else if (prev.activeThreadId && threads.some(t => t.threadId === prev.activeThreadId)) {
    nextActive = prev.activeThreadId;
  } else if (savedTid && threads.some(t => t.threadId === savedTid)) {
    nextActive = savedTid;
  } else {
    nextActive = pickDefaultThreadId(threads);
  }
  saveActiveThreadId(projectId, nextActive);
  return {
    byProject: {
      ...s.byProject,
      [projectId]: { ...prev, threads, activeThreadId: nextActive },
    },
  };
}

/** The chat with the card of this plan. It need not be the active one. */
export const chatOfPlan = (projectId: string, planId: string): ResearchThread | undefined =>
  useAppStore
    .getState()
    .getSlice(projectId)
    .threads.find(th => th.items.some(it => it.plan?.planId === planId));

const threadOrder = new AnswerOrder();
const byThreadId = (threads: ResearchThread[]) => new Map(threads.map(th => [th.threadId, th]));

const panelsOpen = loadPanelsOpen();

export const useAppStore = create<AppUiState>((set, get) => ({
  leftRailOpen: panelsOpen.left,
  rightRailOpen: panelsOpen.right,
  narrowHint: false,
  viewMode: "workspace",
  settingsTab: "harnesses",
  drawerOpen: false,
  drawerTab: "terminal",
  inspectorTab: "evidence",
  paletteOpen: false,
  customAcpModalOpen: false,
  busy: false,
  activeTurns: {},
  followUps: {},
  threadSearchOpen: false,
  threadSearchQuery: "",
  draftsSaved: true,
  byProject: {},

  setLeftRailOpen: v => set(s => ({ leftRailOpen: typeof v === "function" ? v(s.leftRailOpen) : v })),
  setRightRailOpen: v => set(s => ({ rightRailOpen: typeof v === "function" ? v(s.rightRailOpen) : v })),
  setNarrowHint: narrowHint => set({ narrowHint }),
  setViewMode: viewMode => set({ viewMode }),
  setSettingsTab: settingsTab => set({ settingsTab }),
  setDrawerOpen: v => set(s => ({ drawerOpen: typeof v === "function" ? v(s.drawerOpen) : v })),
  setDrawerTab: drawerTab => set({ drawerTab }),
  setInspectorTab: inspectorTab => set({ inspectorTab }),
  setPaletteOpen: v => set(s => ({ paletteOpen: typeof v === "function" ? v(s.paletteOpen) : v })),
  setCustomAcpModalOpen: customAcpModalOpen => set({ customAcpModalOpen }),
  setBusy: busy => set({ busy }),
  setFollowUp: (chatKey, state) =>
    set(({ followUps: { [chatKey]: _, ...others } }) => ({
      followUps: state ? { ...others, [chatKey]: state } : others,
    })),
  setThreadSearchOpen: v => set(s => ({ threadSearchOpen: typeof v === "function" ? v(s.threadSearchOpen) : v })),
  setThreadSearchQuery: threadSearchQuery => set({ threadSearchQuery }),
  setDraftsSaved: draftsSaved => set({ draftsSaved }),

  getSlice: projectId => {
    if (!projectId) return emptySlice();
    return get().byProject[projectId] ?? emptySlice();
  },

  setProjectThreads: (projectId, threads, activeThreadId) => {
    const before = byThreadId(get().getSlice(projectId).threads);
    const after = byThreadId(threads);
    for (const id of new Set([...before.keys(), ...after.keys()]))
      if (before.get(id) !== after.get(id)) threadOrder.changed(`${projectId}/${id}`);
    set(s => withThreads(s, projectId, threads, activeThreadId));
  },

  askThreads: () => threadOrder.ask(),

  setLoadedThreads: (projectId, asked, answer) => {
    const before = get().getSlice(projectId).threads;
    const merge = (list: ResearchThread[]) =>
      threadOrder.merge(projectId, asked, byThreadId(before), byThreadId(list)).map(([, th]) => th);
    const threads = answer ? merge(answer) : before;
    set(s => {
      const { byProject } = answer ? withThreads(s, projectId, threads) : s;
      return { byProject: { ...byProject, [projectId]: { ...(byProject[projectId] ?? emptySlice()), loaded: true } } };
    });
    return threads;
  },

  setActiveThreadId: (projectId, threadId) =>
    set(s => {
      const prev = s.byProject[projectId] ?? emptySlice();
      saveActiveThreadId(projectId, threadId);
      return {
        byProject: {
          ...s.byProject,
          [projectId]: { ...prev, activeThreadId: threadId },
        },
      };
    }),

  updateActiveThreadItems: (projectId, updater) => {
    let result: ThreadMessageItem[] = [];
    set(s => {
      const prev = s.byProject[projectId] ?? emptySlice();
      const tid = prev.activeThreadId ?? prev.threads[0]?.threadId ?? null;
      if (!tid) return s;
      threadOrder.changed(`${projectId}/${tid}`);
      const nextThreads = prev.threads.map(th => {
        if (th.threadId !== tid) return th;
        result = updater(th.items);
        return { ...th, items: result, updatedAt: new Date().toISOString() };
      });
      return {
        byProject: {
          ...s.byProject,
          [projectId]: { ...prev, threads: nextThreads, activeThreadId: tid },
        },
      };
    });
    return result;
  },

  updateThreadItemsById: (projectId, threadId, updater) => {
    let result: ThreadMessageItem[] = [];
    set(s => {
      const prev = s.byProject[projectId] ?? emptySlice();
      const found = prev.threads.some(th => th.threadId === threadId);
      if (!found) {
        result = updater([]);
        return s;
      }
      threadOrder.changed(`${projectId}/${threadId}`);
      const nextThreads = prev.threads.map(th => {
        if (th.threadId !== threadId) return th;
        result = updater(th.items);
        return { ...th, items: result, updatedAt: new Date().toISOString() };
      });
      return {
        byProject: {
          ...s.byProject,
          [projectId]: { ...prev, threads: nextThreads },
        },
      };
    });
    return result;
  },

  setProjectStreamIds: (projectId, activeStreamIds) =>
    set(s => {
      const prev = s.byProject[projectId] ?? emptySlice();
      return {
        byProject: {
          ...s.byProject,
          [projectId]: { ...prev, activeStreamIds },
        },
      };
    }),

  projectOfStream: streamId => {
    const { byProject } = get();
    return Object.keys(byProject).find(projectId => byProject[projectId].activeStreamIds.includes(streamId));
  },

  stashDraft: (projectId, draft) =>
    set(s => {
      const trimmed = draft.trim();
      if (!trimmed) return s;
      const prev = s.byProject[projectId] ?? emptySlice();
      return {
        byProject: {
          ...s.byProject,
          [projectId]: { ...prev, draftStash: [trimmed, ...prev.draftStash].slice(0, 8) },
        },
      };
    }),

  popDraft: (projectId, index) => {
    const prev = get().byProject[projectId] ?? emptySlice();
    const picked = prev.draftStash[index] ?? "";
    set(s => {
      const cur = s.byProject[projectId] ?? emptySlice();
      return {
        byProject: {
          ...s.byProject,
          [projectId]: {
            ...cur,
            draftStash: cur.draftStash.filter((_, i) => i !== index),
          },
        },
      };
    });
    return picked;
  },

  pushPromptHistory: (projectId, prompt) =>
    set(s => {
      const trimmed = prompt.trim();
      if (!trimmed) return s;
      const prev = s.byProject[projectId] ?? emptySlice();
      const filtered = prev.promptHistory.filter(x => x !== trimmed);
      return {
        byProject: {
          ...s.byProject,
          [projectId]: { ...prev, promptHistory: [trimmed, ...filtered].slice(0, 40) },
        },
      };
    }),

  upsertPlan: (projectId, plan) =>
    set(s => {
      const prev = s.byProject[projectId] ?? emptySlice();
      const idx = prev.plans.findIndex(p => p.planId === plan.planId);
      const plans = idx >= 0 ? prev.plans.map(p => (p.planId === plan.planId ? plan : p)) : [plan, ...prev.plans];
      return {
        byProject: {
          ...s.byProject,
          [projectId]: { ...prev, plans },
        },
      };
    }),

  setUndoArchived: (projectId, undoArchived) =>
    set(s => {
      const prev = s.byProject[projectId] ?? emptySlice();
      return {
        byProject: {
          ...s.byProject,
          [projectId]: { ...prev, undoArchived },
        },
      };
    }),
}));
