import type { ProposedPlan, QueuedTurnItem, ThreadMessageItem } from "../../../../packages/contracts/src/browser.ts";
import type { ComposerMode } from "../components/ComposerIsland.tsx";
import { setNotice } from "../store/banners.ts";
import { openProjectId, useProjectData } from "../store/projectData.ts";
import { createChat } from "../store/projectCommands.ts";
import { chatOfPlan, useAppStore } from "../store/useAppStore.ts";
import { quiet, type Command, type Dispatcher } from "./dispatcher.ts";
import { errorText } from "./errorText.ts";
import { sendFollowUp } from "./followUp.ts";
import { makeThreadKey } from "./sessionRegistry.ts";
import { runTurn, type TurnRequest, type TurnWindow } from "./runTurn.ts";
import { approvePlan, PlanSessionConflict, sessionKeyOf, type TurnAgent } from "./turns.ts";

/** What the composer shows. A turn that has begun, or a plan that is approved, keeps its own. */
export type ComposerState = Omit<TurnRequest, "text" | "approved"> & {
  agent: TurnAgent;
  prompt: string;
  /** Takes a text that was sent out of the draft of its chat, whichever is open by now, unless the user has changed it. */
  clearDraft: (projectId: string, threadId: string | null, sent: string) => void;
};

/**
 * What the user does with turns, in the chat that is shown. Made anew for each render, so a command goes on with what the
 * composer showed at the click.
 */
export function turnCommands(window: TurnWindow & { dispatch: Dispatcher["dispatch"] }, composer: ComposerState) {
  const { dispatch, registry, chats, t, refreshInbox } = window;
  const { agent, prompt, clearDraft, ...request } = composer;

  const shownChat = () => {
    const projectId = openProjectId();
    const threadId = projectId && useAppStore.getState().getSlice(projectId).activeThreadId;
    return projectId && threadId ? { projectId, threadId, key: makeThreadKey(projectId, threadId) } : null;
  };

  /** The session of the running turn, else the one that the chat has with the agent of the composer. */
  const shownSession = (): string | null => {
    const chat = shownChat();
    if (!chat) return null;
    const { projectId, threadId } = chat;
    const activeTurn = registry.getActiveTurn(projectId, threadId);
    if (activeTurn?.sessionId) return activeTurn.sessionId;
    return registry.getSession(sessionKeyOf(projectId, threadId, agent)) ?? null;
  };

  const executeTurn = (command: Command, threadId: string, turn: Pick<TurnRequest, "text" | "mode" | "approved">) =>
    runTurn(command, threadId, agent, { ...request, ...turn }, window);

  /** Runs a turn in the chat that is shown, or in a new one if there is none. */
  const runShownChat = (text: string, mode: ComposerMode, fromComposer: boolean) =>
    dispatch(async command => {
      if (!text.trim()) return;
      const { projectId } = command;
      const { threads, activeThreadId } = useAppStore.getState().getSlice(projectId);
      const threadId = activeThreadId ?? threads[0]?.threadId ?? (await createChat(command, t("threads.new")));
      // The draft of the project without a chat, if this one is new.
      if (fromComposer) clearDraft(projectId, activeThreadId, text);
      await executeTurn(command, threadId, { text, mode });
    });

  return {
    send: async () => {
      // The text is still in the composer because the host is about to get it.
      if (useAppStore.getState().followUps[shownChat()?.key ?? ""]) return;
      const pid = openProjectId();
      if (pid && prompt.trim()) useAppStore.getState().pushPromptHistory(pid, prompt);
      await runShownChat(prompt, request.mode, true);
    },

    retry: ({ prompt, mode }: NonNullable<ThreadMessageItem["retryContext"]>) => runShownChat(prompt, mode, false),

    cancel: async () => {
      const chat = shownChat();
      if (!chat) return;
      const activeTurn = registry.getActiveTurn(chat.projectId, chat.threadId);
      if (activeTurn) activeTurn.cancelRequested = true;
      const immediate = shownSession();
      if (immediate) {
        await dispatch(({ send }) => send("harness.turn.cancel", { sessionId: immediate }), {
          ...quiet,
          project: chat.projectId,
        });
        return;
      }
      const begun = activeTurn?.begun;
      if (!begun) return;
      await dispatch(
        async ({ send }) => {
          const sessionId = await begun;
          if (sessionId) await send("harness.turn.cancel", { sessionId });
        },
        { ...quiet, project: chat.projectId },
      );
    },

    /**
     * A message for the turn that is running in the chat that is shown. If its agent is still starting, the message waits
     * for that. The composer keeps the text until the host has it, and also if the agent cannot be started.
     */
    followUp: async (how: "queue" | "steer") => {
      const text = prompt.trim();
      const chat = shownChat();
      const { followUps, setFollowUp, pushPromptHistory } = useAppStore.getState();
      if (!text || !chat || followUps[chat.key]) return;
      const { projectId, threadId, key } = chat;
      const begun = registry.getActiveTurn(projectId, threadId)?.begun;
      const shown = shownSession();
      if (!begun && !shown) return;
      const { mode, agentLang, manuscriptLang } = request;
      const send = async ({ client }: Command) => {
        if (begun) setFollowUp(key, "starting");
        const sessionId = begun ? await begun : shown;
        if (!sessionId) return;
        setFollowUp(key, "sending");
        await sendFollowUp(client, how, projectId, { sessionId, prompt: text, mode, agentLang, manuscriptLang });
        pushPromptHistory(projectId, text);
        clearDraft(projectId, threadId, prompt);
      };
      await dispatch(send, { project: projectId }).finally(() => setFollowUp(key, null));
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
        error: err => (err instanceof PlanSessionConflict ? t("plan.sessionConflict") : errorText(t, err)),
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
