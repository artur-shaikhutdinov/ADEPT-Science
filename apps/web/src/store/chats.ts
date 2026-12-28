import type {
  ProposedPlan,
  ResearchThread,
  ThreadMessageItem,
  ThreadTriageBucket,
} from "../../../../packages/contracts/src/browser.ts";
import type { Translate } from "../i18n/index.ts";
import { chatTitle } from "../lib/chatTitle.ts";
import { quiet, type Command, type Dispatcher } from "../lib/dispatcher.ts";
import { errorText } from "../lib/errorText.ts";
import { savedChange, withLostAnswer, withRunningCard, withRunningItems } from "../lib/runningTurn.ts";
import type { ActiveTurnRecord, ThreadSessionRegistry } from "../lib/sessionRegistry.ts";
import { useProjectData } from "./projectData.ts";
import { chatOfPlan, useAppStore, type ProjectUiSlice } from "./useAppStore.ts";

/** How long an archived chat can be brought back with one click. */
const UNDO_ARCHIVE_MS = 5000;

/** Shows a chat of the project. Returns false if there is no such chat. */
export const showChat = (projectId: string, threadId: string): boolean => {
  const { getSlice, setActiveThreadId } = useAppStore.getState();
  if (!getSlice(projectId).threads.some(th => th.threadId === threadId)) return false;
  setActiveThreadId(projectId, threadId);
  return true;
};

export type Chats = ReturnType<typeof createChats>;

/** Changes of chats, by the user and by turns that run in them. Each names its chat, so it does not matter what is open. */
export function createChats({
  dispatch,
  t,
  registry,
  agentName,
  showTurns,
}: {
  dispatch: Dispatcher["dispatch"];
  t: Translate;
  registry: ThreadSessionRegistry;
  agentName: (profileId: string) => string;
  /** Call this after a change of the registry: it is not a state of React. */
  showTurns: () => void;
}) {
  /** Changes the messages of a chat and saves them. Without a chat, for example after all were archived, only shows them. */
  const changeItems = (
    projectId: string,
    threadId: string | null,
    updater: (prev: ThreadMessageItem[]) => ThreadMessageItem[],
  ) => {
    const { getSlice, updateThreadItemsById } = useAppStore.getState();
    const slice = getSlice(projectId);
    const tid = threadId ?? slice.activeThreadId ?? slice.threads[0]?.threadId ?? null;
    if (!tid) {
      useProjectData.getState().change(projectId, ({ unsavedCards }) => ({ unsavedCards: updater(unsavedCards) }));
      return;
    }
    let before: ThreadMessageItem[] = [];
    const next = updateThreadItemsById(projectId, tid, prev => updater((before = prev)));
    const change = savedChange(before, next);
    if (change) {
      void dispatch(({ send }) => send("thread.update", { threadId: tid, ...change }), {
        project: projectId,
        error: err => t("center.threadSaveFailed", { message: errorText(t, err) }),
      });
    }
  };

  /** Changes the card of a plan in the chat that has it, also if another one is open now. */
  const changePlanCard = (
    projectId: string,
    planId: string,
    change: (card: ThreadMessageItem, plan: ProposedPlan) => ThreadMessageItem,
  ) => {
    const chat = chatOfPlan(projectId, planId);
    if (!chat) return;
    changeItems(projectId, chat.threadId, prev =>
      prev.map(it => (it.plan?.planId === planId ? change(it, it.plan) : it)),
    );
  };

  const withCard = (items: ThreadMessageItem[], turn: ActiveTurnRecord) =>
    withRunningCard(items, turn, agentName(turn.profileId));

  /** Shows the card of a running turn with its text so far. It is not saved: the host has the text. */
  const showTurn = (turn: ActiveTurnRecord) =>
    useAppStore.getState().updateThreadItemsById(turn.projectId, turn.threadId, prev => withCard(prev, turn));

  /** Chats as the host sent them, with what only this window has of their running turns. */
  const fromHost = (projectId: string, threads: ResearchThread[]) => {
    const running = (threadId: string) => registry.getActiveTurn(projectId, threadId);
    const shown = useAppStore.getState().getSlice(projectId).threads;
    return withRunningItems(threads, shown, threadId => running(threadId)?.turnId).map(th => {
      const turn = running(th.threadId);
      return turn ? { ...th, items: withCard(th.items, turn) } : th;
    });
  };

  /** The answer to a change of one chat, for example of its place in the list. */
  const replace = (projectId: string, answer: ResearchThread, activeThreadId?: string) => {
    const [updated] = fromHost(projectId, [answer]);
    const { getSlice, setProjectThreads } = useAppStore.getState();
    const list = getSlice(projectId).threads.map(th => (th.threadId === updated.threadId ? updated : th));
    setProjectThreads(projectId, list, activeThreadId);
  };

  /**
   * Shows what only the host has of chats with a running turn, and ends the turns that this window does not wait for, once
   * the host has their answers. `threads` are as the host has them.
   */
  const settleTurns = (projectId: string, threads: ResearchThread[]) => {
    const { getSlice } = useAppStore.getState();
    for (const th of threads) {
      if (registry.getActiveTurn(projectId, th.threadId)) replace(projectId, th);
      const shown = getSlice(projectId).threads.find(x => x.threadId === th.threadId)?.items ?? [];
      const settled = registry.settle(projectId, th, shown);
      if (settled?.answered) replace(projectId, th);
      else if (settled) {
        const message = t("center.answerLost");
        changeItems(projectId, th.threadId, prev => withLostAnswer(prev, settled.turnId, message));
      }
    }
    showTurns();
  };

  /** Moves a chat to another part of the list. */
  const move = async ({ projectId, send }: Command, threadId: string, triage: ThreadTriageBucket, show?: string) =>
    replace(projectId, await send("thread.update", { threadId, triage }), show);

  /** For each project, since the user can go to another one meanwhile. */
  const undoTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const archive = async ({ projectId, send }: Command, chat: ResearchThread) => {
    const { threadId, triage: prevTriage } = chat;
    await send("thread.archive", { threadId });
    registry.deleteByThread(projectId, threadId);
    showTurns();
    const { getSlice, setProjectThreads, setUndoArchived } = useAppStore.getState();
    const next = getSlice(projectId).threads.filter(x => x.threadId !== threadId);
    setProjectThreads(projectId, next);
    setUndoArchived(projectId, { threadId, title: chatTitle(t, chat), prevTriage });
    clearTimeout(undoTimers.get(projectId));
    undoTimers.set(
      projectId,
      setTimeout(() => setUndoArchived(projectId, null), UNDO_ARCHIVE_MS),
    );
    if (next.length === 0) useProjectData.getState().change(projectId, { unsavedCards: [] });
  };

  /** Brings an archived chat back, to the top of the list. Its turn may have gone on in the meantime. */
  const restore = (projectId: string, archived: NonNullable<ProjectUiSlice["undoArchived"]>) => {
    const { threadId, prevTriage } = archived;
    const work = async ({ send }: Command) => {
      const restored = await send("thread.restore", { threadId, triage: prevTriage });
      const { getSlice, setProjectThreads, setUndoArchived } = useAppStore.getState();
      const others = getSlice(projectId).threads.filter(x => x.threadId !== threadId);
      setProjectThreads(projectId, [restored, ...others], threadId);
      replace(projectId, restored, threadId);
      setUndoArchived(projectId, null);
      settleTurns(projectId, [restored]);
    };
    return dispatch(work, { project: projectId, ...quiet });
  };

  return { changeItems, changePlanCard, showTurn, fromHost, settleTurns, move, archive, restore };
}
