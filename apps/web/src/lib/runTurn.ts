import type {
  HarnessModelsResult,
  ProposedPlan,
  ThreadMessageItem,
} from "../../../../packages/contracts/src/browser.ts";
import type { ComposerMode } from "../components/ComposerIsland.tsx";
import type { Locale, Translate } from "../i18n/index.ts";
import { setAlert, setNotice } from "../store/banners.ts";
import type { Chats } from "../store/chats.ts";
import { openProjectId } from "../store/projectData.ts";
import { useAppStore } from "../store/useAppStore.ts";
import { ClientRpcError } from "../transport/client.ts";
import type { Command } from "./dispatcher.ts";
import { wholeAnswer } from "./runningTurn.ts";
import { answerCardId, type ActiveTurnRecord, type ThreadSessionRegistry } from "./sessionRegistry.ts";
import { startError } from "./startError.ts";
import { sendTurn, sessionKeyOf, type TurnAgent } from "./turns.ts";

/** What the user has asked for, with what the window knew at that moment. */
export type TurnRequest = {
  userText: string;
  effectiveMode: ComposerMode;
  approved?: ProposedPlan;
  /** The agent makes a plan first, and the user approves it. */
  agreePlanFirst: boolean;
  agentLang: Locale;
  manuscriptLang: Locale;
  /** The name of the agent, and its models if they are known. */
  profileDisplayName: string;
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
  originThreadId: string,
  agent: TurnAgent,
  opts: TurnRequest,
  { registry, chats, showTurns, t, loadModels, refreshResults, refreshInbox }: TurnWindow,
): Promise<void> {
  const { projectId: originProjectId } = command;
  const { profileId, model, permissionMode } = agent;
  const userText = opts.userText.trim();
  if (!userText) return;
  const { profileDisplayName, models } = opts;
  const initialModelLabel = model || models?.resolvedDefaultModel || "";
  const activeTitle = initialModelLabel ? `${profileDisplayName} · ${initialModelLabel}` : profileDisplayName;
  const startedAt = Date.now();
  // The host uses this ID, so the message is saved with it before the turn is sent, and approvals find the card (UX-02).
  const turnId = crypto.randomUUID();
  const pendingId = answerCardId(turnId);

  const { activeThreadId } = useAppStore.getState().getSlice(originProjectId);
  if (openProjectId() === originProjectId && activeThreadId === originThreadId) setAlert("");
  const retryContext: NonNullable<ThreadMessageItem["retryContext"]> = {
    prompt: userText,
    mode: opts.effectiveMode,
  };

  const appendInitial = (prev: ThreadMessageItem[]): ThreadMessageItem[] => [
    ...prev,
    {
      id: `user-${startedAt}`,
      kind: "user",
      title: `${opts.effectiveMode.toUpperCase()} · ${profileDisplayName} (${permissionMode})`,
      body: userText,
      turnId,
    },
    {
      id: pendingId,
      kind: "assistant",
      title: activeTitle,
      body: "",
      status: "thinking",
      startedAt,
      retryContext,
      turnId,
    },
  ];
  chats.changeItems(originProjectId, originThreadId, appendInitial);

  // Mark thread active immediately (even while session.start is in flight)
  const activeTurn: ActiveTurnRecord = {
    projectId: originProjectId,
    threadId: originThreadId,
    cardId: pendingId,
    sessionId: registry.getSession(sessionKeyOf(originProjectId, originThreadId, agent)) ?? "",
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
      prompt: userText,
      mode: opts.effectiveMode,
      ...(opts.effectiveMode === "research" && opts.agreePlanFirst ? { mutating: true } : {}),
      agentLang: opts.agentLang,
      manuscriptLang: opts.manuscriptLang,
    };
    const begins = (sessionId: string) => {
      activeTurn.sessionId = sessionId;
      showTurns();
      sent = true;
    };
    const turn = await sendTurn(command, registry, originThreadId, agent, message, begins, opts.approved);
    const elapsedMs = Date.now() - startedAt;
    const finalStatus: ThreadMessageItem["status"] =
      turn?.outcome === "cancelled"
        ? "cancelled"
        : turn?.outcome === "failed" || turn?.outcome === "stop_unconfirmed"
          ? "error"
          : "done";
    const resolveDisplayLabel = (modelId?: string | null): string => {
      if (!modelId) return "";
      return models?.models.find(m => m.id === modelId)?.label || modelId;
    };
    const resolvedModelId: string | null =
      typeof turn?.resolvedModel === "string" && turn.resolvedModel.trim() ? turn.resolvedModel.trim() : null;
    const requestedModelId: string | null =
      typeof turn?.requestedModel === "string" && turn.requestedModel.trim()
        ? turn.requestedModel.trim()
        : model || null;
    const displayModel = resolveDisplayLabel(resolvedModelId || requestedModelId);
    const resolvedTitle = displayModel ? `${profileDisplayName} · ${displayModel}` : activeTitle;
    const modelProvenance =
      resolvedModelId || requestedModelId || turn?.modelSelectionVerified !== undefined
        ? {
            requestedModel: requestedModelId,
            resolvedModel: resolvedModelId,
            displayLabel: displayModel || undefined,
            verified: Boolean(turn?.modelSelectionVerified),
            ...(typeof turn?.modelVerificationReason === "string" && turn.modelVerificationReason
              ? { warning: turn.modelVerificationReason }
              : {}),
          }
        : undefined;
    const errorMessage: string | undefined =
      typeof turn?.error === "string" && turn.error.trim().length > 0 ? turn.error : undefined;
    const errorCode: string | undefined =
      typeof turn?.errorCode === "string" && turn.errorCode.trim().length > 0 ? turn.errorCode : undefined;

    if (turn?.fallbackNotice?.from && turn?.fallbackNotice?.to) {
      setNotice(
        t("center.autoFallbackNotice", {
          from: String(turn.fallbackNotice.from),
          to: String(turn.fallbackNotice.to),
        }),
        originProjectId,
      );
    }

    chats.changeItems(originProjectId, originThreadId, prev => {
      const idx = prev.findIndex(x => x.id === pendingId);
      const rawBody = wholeAnswer(idx >= 0 ? prev[idx].body : "", turn?.text);
      const missingChars = rawBody === turn?.text ? undefined : prev[idx]?.missingChars;
      // P2-3: When a ProposedPlan is returned, replace the pending assistant card in-place with
      // one unified plan card (keeping raw agent text inside a collapsed <details>).
      if (turn?.proposedPlan) {
        const planCard: ThreadMessageItem = {
          id: `plan-${turn.proposedPlan.planId}`,
          kind: "plan",
          title: turn.proposedPlan.title,
          body: rawBody,
          status: finalStatus,
          elapsedMs,
          ...(typeof turn?.turnId === "string" ? { turnId: turn.turnId } : {}),
          ...(modelProvenance ? { modelProvenance } : {}),
          plan: turn.proposedPlan,
          retryContext,
        };
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = planCard;
          return copy;
        }
        return [...prev, planCard];
      }
      if (idx >= 0) {
        const copy = [...prev];
        const existing = copy[idx];
        copy[idx] = {
          ...existing,
          title: resolvedTitle,
          body: rawBody,
          missingChars,
          status: finalStatus,
          elapsedMs,
          ...(typeof turn?.turnId === "string" ? { turnId: turn.turnId } : {}),
          ...(modelProvenance ? { modelProvenance } : {}),
          ...(errorMessage ? { errorMessage } : {}),
          ...(errorCode ? { errorCode } : {}),
          retryContext,
        };
        return copy;
      }
      return [
        ...prev,
        {
          id: `turn-${turn?.turnId ?? startedAt}`,
          kind: "assistant",
          title: resolvedTitle,
          body: turn?.text || "",
          status: finalStatus,
          elapsedMs,
          ...(typeof turn?.turnId === "string" ? { turnId: turn.turnId } : {}),
          ...(modelProvenance ? { modelProvenance } : {}),
          ...(errorMessage ? { errorMessage } : {}),
          ...(errorCode ? { errorCode } : {}),
          retryContext,
        },
      ];
    });
    if (turn?.outcome === "completed" || errorCode === "modelNotFound") {
      loadModels(profileId);
    }
    if (openProjectId() === originProjectId) {
      await refreshResults(originProjectId);
    }
    void refreshInbox();
  } catch (err) {
    if (sent && err instanceof ClientRpcError && err.failure.code === "TRANSPORT_ERROR") {
      // The host may go on with the turn. The next subscription tells, and until then the card stays as it is.
      activeTurn.awaited = false;
      return;
    }
    if (err instanceof ClientRpcError && err.failure.code === "HARNESS_UNAVAILABLE") {
      registry.deleteSession(sessionKeyOf(originProjectId, originThreadId, agent));
    }
    const msg = startError(t, err);
    const elapsedMs = Date.now() - startedAt;
    setAlert(msg, originProjectId);
    chats.changeItems(originProjectId, originThreadId, prev => {
      const idx = prev.findIndex(x => x.id === pendingId);
      if (idx < 0) return prev;
      const copy = [...prev];
      copy[idx] = {
        ...copy[idx],
        status: "error",
        elapsedMs,
        errorMessage: msg,
        retryContext,
      };
      return copy;
    });
  } finally {
    if (activeTurn.awaited) {
      registry.clearActiveTurn(originProjectId, originThreadId);
      // The host may have started the next one from the queue before its answer came here.
      const next = registry.getActiveTurn(originProjectId, originThreadId);
      if (next) chats.showTurn(next);
    }
    showTurns();
  }
}
