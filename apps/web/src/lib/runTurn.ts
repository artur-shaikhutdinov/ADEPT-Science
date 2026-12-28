import type { HarnessModelsResult, ProposedPlan } from "../../../../packages/contracts/src/browser.ts";
import type { ComposerMode } from "../components/ComposerIsland.tsx";
import type { Locale, Translate } from "../i18n/index.ts";
import { setAlert, setNotice } from "../store/banners.ts";
import type { Chats } from "../store/chats.ts";
import { openProjectId } from "../store/projectData.ts";
import { useAppStore } from "../store/useAppStore.ts";
import { ClientRpcError } from "../transport/client.ts";
import type { Command } from "./dispatcher.ts";
import { errorText } from "./errorText.ts";
import { answerCardId, type ActiveTurnRecord, type ThreadSessionRegistry } from "./sessionRegistry.ts";
import { startError } from "./startError.ts";
import { withEndedTurn, withFailedTurn, withNewAgent, withSentTurn, type SentTurn } from "./turnCards.ts";
import { sendTurn, sessionKeyOf, type TurnAgent } from "./turns.ts";

/** What the user has asked for, with what the window knew at that moment. */
export type TurnRequest = {
  text: string;
  mode: ComposerMode;
  approved?: ProposedPlan;
  /** The agent makes a plan first, and the user approves it. */
  agreePlanFirst: boolean;
  agentLang: Locale;
  manuscriptLang: Locale;
  agentName: string;
  /** The models of the agent, if they are known. */
  models?: HarnessModelsResult;
};

/** The window that the turn runs in. */
export type TurnWindow = {
  registry: ThreadSessionRegistry;
  chats: Chats;
  showTurns: () => void;
  t: Translate;
  loadModels: (profileId: string) => void;
  refreshResults: (projectId: string) => Promise<void>;
  refreshInbox: () => Promise<void>;
};

/** Runs a turn in this chat of the project of `command`, with this agent, whatever is open or becomes open. */
export async function runTurn(
  command: Command,
  threadId: string,
  agent: TurnAgent,
  request: TurnRequest,
  { registry, chats, showTurns, t, loadModels, refreshResults, refreshInbox }: TurnWindow,
): Promise<void> {
  const { projectId } = command;
  const { profileId } = agent;
  const { mode, agentName, models, agentLang, manuscriptLang } = request;
  const prompt = request.text.trim();
  if (!prompt) return;
  const startedAt = Date.now();
  // The host uses this ID, so the message is saved with it before the turn is sent, and approvals find the card (UX-02).
  const turnId = crypto.randomUUID();
  const turn: SentTurn = { turnId, startedAt, agent, agentName, models, retryContext: { prompt, mode } };

  const { activeThreadId } = useAppStore.getState().getSlice(projectId);
  if (openProjectId() === projectId && activeThreadId === threadId) setAlert("");
  chats.changeItems(projectId, threadId, prev => withSentTurn(prev, turn));

  const { promise: begun, resolve: setBegun } = Promise.withResolvers<string | null>();
  // Mark thread active immediately (even while session.start is in flight)
  const activeTurn: ActiveTurnRecord = {
    projectId,
    threadId,
    cardId: answerCardId(turnId),
    sessionId: registry.getSession(sessionKeyOf(projectId, threadId, agent)) ?? "",
    begun,
    startedAt,
    profileId,
    turnId,
    live: { textStart: 0, text: "" },
    awaited: true,
  };
  registry.setActiveTurn(activeTurn);
  showTurns();
  let sent = false;

  try {
    const message = {
      turnId,
      taskId: `task-${startedAt}-${Math.random().toString(36).slice(2, 6)}`,
      prompt,
      mode,
      ...(mode === "research" && request.agreePlanFirst ? { mutating: true } : {}),
      agentLang,
      manuscriptLang,
    };
    const begins = (sessionId: string) => {
      activeTurn.sessionId = sessionId;
      if (registry.unaware.delete(sessionId))
        chats.changeItems(projectId, threadId, prev => withNewAgent(prev, turnId, t));
      showTurns();
      sent = true;
      // `sendTurn` goes on at once, so the host gets this turn before a message that waits for it.
      setBegun(sessionId);
    };
    const result = await sendTurn(command, registry, threadId, agent, message, begins, request.approved, () =>
      Boolean(activeTurn.cancelRequested),
    );
    const elapsedMs = Date.now() - startedAt;
    const { from, to } = result.fallbackNotice ?? {};
    if (from && to) setNotice(t("center.autoFallbackNotice", { from, to }), projectId);
    chats.changeItems(projectId, threadId, prev => withEndedTurn(prev, turn, result, elapsedMs));
    if (result.outcome === "completed" || result.errorCode === "modelNotFound") loadModels(profileId);
  } catch (err) {
    const code = err instanceof ClientRpcError ? err.failure.code : null;
    if (sent && code === "TRANSPORT_ERROR") {
      // The host may go on with the turn. The next subscription tells, and until then the card stays as it is.
      activeTurn.awaited = false;
      return;
    }
    if (code === "HARNESS_UNAVAILABLE") registry.deleteSession(sessionKeyOf(projectId, threadId, agent));
    const text = startError(t, err);
    setAlert(text, projectId);
    chats.changeItems(projectId, threadId, prev => withFailedTurn(prev, turn, text, Date.now() - startedAt));
    return;
  } finally {
    setBegun(null);
    if (activeTurn.awaited) {
      registry.clearActiveTurn(projectId, threadId);
      // The host may have started the next one from the queue before its answer came here.
      const next = registry.getActiveTurn(projectId, threadId);
      if (next) chats.showTurn(next);
    }
    showTurns();
  }
  if (openProjectId() === projectId) {
    // The turn has ended well, whatever comes of this. It is over here too, so a plan that it made can be approved.
    await refreshResults(projectId).catch(err => {
      // Without a connection the window says so, and reads them again when it has one.
      if (err instanceof ClientRpcError && err.failure.code === "TRANSPORT_ERROR") return;
      setAlert(t("center.resultsNotRead", { message: errorText(t, err) }), projectId);
    });
  }
  void refreshInbox();
}
