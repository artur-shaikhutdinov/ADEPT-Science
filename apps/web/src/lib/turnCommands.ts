import type { ProposedPlan, QueuedTurnItem, ThreadMessageItem } from "../../../../packages/contracts/src/browser.ts";
import type { ComposerMode } from "../components/ComposerIsland.tsx";
import { setNotice } from "../store/banners.ts";
import { openProjectId, useProjectData } from "../store/projectData.ts";
import { createChat } from "../store/projectCommands.ts";
import { chatOfPlan, useAppStore } from "../store/useAppStore.ts";
import { quiet, type Command, type Dispatcher } from "./dispatcher.ts";
import { sendFollowUp } from "./followUp.ts";
import { runTurn, type TurnRequest, type TurnWindow } from "./runTurn.ts";
import { approvePlan, PlanSessionConflict, sessionKeyOf, type TurnAgent } from "./turns.ts";

/** What the composer shows. A turn that has begun, or a plan that is approved, keeps its own. */
export type ComposerState = Omit<TurnRequest, "text" | "approved"> & {
  agent: TurnAgent;
  prompt: string;
  clearPrompt: () => void;
};

/**
 * What the user does with turns, in the chat that is shown. Made anew for each render, so a command goes on with what the
 * composer showed at the click.
 */
export function turnCommands(window: TurnWindow & { dispatch: Dispatcher["dispatch"] }, composer: ComposerState) {
  const { dispatch, registry, chats, t, refreshInbox } = window;
  const { agent, prompt, clearPrompt, ...request } = composer;

  /** The session of the running turn, else the one that the chat has with the agent of the composer. */
  const shownSession = (): string | null => {
    const pid = openProjectId();
    if (!pid) return null;
    const tid = useAppStore.getState().getSlice(pid).activeThreadId;
    if (!tid) return null;
    const activeTurn = registry.getActiveTurn(pid, tid);
    if (activeTurn?.sessionId) return activeTurn.sessionId;
    return registry.getSession(sessionKeyOf(pid, tid, agent)) ?? null;
  };

  const executeTurn = (command: Command, threadId: string, turn: Pick<TurnRequest, "text" | "mode" | "approved">) =>
    runTurn(command, threadId, agent, { ...request, ...turn }, window);

  /** Runs a turn in the chat that is shown, or in a new one if there is none. */
  const runShownChat = (text: string, mode: ComposerMode, clearDraft: boolean) =>
    dispatch(async command => {
      if (!text.trim()) return;
      const { threads, activeThreadId } = useAppStore.getState().getSlice(command.projectId);
      const threadId = activeThreadId ?? threads[0]?.threadId ?? (await createChat(command, t("threads.new")));
      if (clearDraft) clearPrompt();
      await executeTurn(command, threadId, { text, mode });
    });

  return {
    send: () => {
      const pid = openProjectId();
      if (pid && prompt.trim()) useAppStore.getState().pushPromptHistory(pid, prompt);
      return runShownChat(prompt, request.mode, true);
    },

    retry: ({ prompt, mode }: NonNullable<ThreadMessageItem["retryContext"]>) => runShownChat(prompt, mode, false),

    cancel: async () => {
      const sessionId = shownSession();
      if (sessionId) await dispatch(({ send }) => send("harness.turn.cancel", { sessionId }), quiet);
    },

    /** A message for the turn that is running in the chat that is shown. */
    followUp: async (how: "queue" | "steer") => {
      const sessionId = shownSession();
      const text = prompt.trim();
      if (!sessionId || !text) return;
      await dispatch(({ client, projectId }) => {
        useAppStore.getState().pushPromptHistory(projectId, text);
        clearPrompt();
        const { mode, agentLang, manuscriptLang } = request;
        const message = { sessionId, prompt: text, mode, agentLang, manuscriptLang };
        return sendFollowUp(client, how, projectId, message);
      });
    },

    /** Takes a message out of the queue, unless the agent has got it by now: only the host knows. */
    unqueue: ({ sessionId, turnId }: QueuedTurnItem) =>
      dispatch(async ({ projectId, send }) => {
        const { status } = await send("harness.turn.unqueue", { sessionId, turnId });
        // The event of the host has said so already, unless the project was left or opened again meanwhile.
        useProjectData.getState().change(projectId, ({ queue }) => ({
          queue: queue.filter(item => item.turnId !== turnId),
        }));
        if (status === "started") setNotice(t("queue.alreadySent"), projectId);
      }),

    /** The user has clicked Approve: from now on it does not matter what is open. */
    approvePlan: (planId: string) => {
      const approve = async (command: Command) => {
        const { projectId } = command;
        const chat = chatOfPlan(projectId, planId);
        const card = chat?.items.find(it => it.plan?.planId === planId);
        if (!chat || !card?.plan) return;
        await approvePlan(command, registry, card.plan, agent, {
          show: change =>
            chats.changePlanCard(projectId, planId, (shown, plan) => ({ ...shown, plan: { ...plan, ...change } })),
          run: approved =>
            executeTurn(command, chat.threadId, {
              text: approved.taskPrompt || card.retryContext?.prompt || `Execute approved plan: ${approved.title}`,
              mode: "research",
              approved,
            }),
        });
      };
      return dispatch(approve, {
        error: err => (err instanceof PlanSessionConflict ? t("plan.sessionConflict") : (err as Error).message),
      });
    },

    rejectPlan: (planId: string) =>
      dispatch(async ({ projectId, send }) => {
        if (!chatOfPlan(projectId, planId)) return;
        const updated = await send("harness.plan.reject", { planId });
        chats.changePlanCard(projectId, planId, card => ({ ...card, plan: updated }));
        void refreshInbox();
      }),

    revisePlan: (planId: string, steps: ProposedPlan["steps"], summary?: string) =>
      dispatch(async ({ projectId, send }) => {
        if (!chatOfPlan(projectId, planId)) return;
        const updated = await send("harness.plan.revise", { planId, steps, ...(summary ? { summary } : {}) });
        chats.changePlanCard(projectId, planId, card => ({ ...card, title: updated.title, plan: updated }));
        void refreshInbox();
      }),
  };
}
