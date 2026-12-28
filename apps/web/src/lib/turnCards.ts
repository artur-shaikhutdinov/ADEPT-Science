import type {
  HarnessModelsResult,
  ModelProvenance,
  ThreadMessageItem,
} from "../../../../packages/contracts/src/browser.ts";
import type { RpcResultOf } from "../../../../packages/contracts/src/rpc.ts";
import type { Translate } from "../i18n/index.ts";
import { wholeAnswer } from "./runningTurn.ts";
import { answerCardId } from "./sessionRegistry.ts";
import type { TurnAgent } from "./turns.ts";

/** A turn that this window has sent, as its cards need it. */
export type SentTurn = {
  turnId: string;
  startedAt: number;
  agent: TurnAgent;
  agentName: string;
  /** The models of the agent, if they are known. */
  models?: HarnessModelsResult;
  retryContext: NonNullable<ThreadMessageItem["retryContext"]>;
};
type TurnResult = RpcResultOf<"harness.turn.send">;

const titleOf = ({ agentName }: SentTurn, model: string) => (model ? `${agentName} · ${model}` : agentName);
const firstTitle = (turn: SentTurn) => titleOf(turn, turn.agent.model || turn.models?.resolvedDefaultModel || "");

/** The messages with that of the user and a card for the answer. */
export const withSentTurn = (items: ThreadMessageItem[], turn: SentTurn): ThreadMessageItem[] => {
  const { turnId, startedAt, agent, agentName, retryContext } = turn;
  return [
    ...items,
    {
      id: `user-${startedAt}`,
      kind: "user",
      title: `${retryContext.mode.toUpperCase()} · ${agentName} (${agent.permissionMode})`,
      body: retryContext.prompt,
      turnId,
    },
    {
      id: answerCardId(turnId),
      kind: "assistant",
      title: firstTitle(turn),
      body: "",
      status: "thinking",
      startedAt,
      retryContext,
      turnId,
    },
  ];
};

const NEW_AGENT = "center.newAgentBody";

/**
 * The messages with a notice before this turn that its agent does not know the ones above. Not if there is no answer above, or
 * if a notice says so already and nothing was answered since.
 */
export function withNewAgent(items: ThreadMessageItem[], turnId: string, t: Translate): ThreadMessageItem[] {
  const at = items.findIndex(it => it.kind === "user" && it.turnId === turnId);
  const before = items.slice(0, Math.max(0, at));
  const unknown = before.slice(before.findLastIndex(it => it.bodyKey === NEW_AGENT) + 1);
  if (!unknown.some(it => it.kind !== "user" && it.turnId && it.body.trim())) return items;
  const notice: ThreadMessageItem = {
    id: `new-agent-${turnId}`,
    kind: "assistant",
    title: t("center.newAgentTitle"),
    titleKey: "center.newAgentTitle",
    body: t(NEW_AGENT),
    bodyKey: NEW_AGENT,
  };
  return [...before, notice, ...items.slice(at)];
}

/** Which model has answered. Undefined if the host does not say and none was chosen. */
function provenanceOf({ agent, models }: SentTurn, result: TurnResult): ModelProvenance | undefined {
  const requestedModel = result.requestedModel?.trim() || agent.model || null;
  const resolvedModel = result.resolvedModel?.trim() || null;
  const model = resolvedModel || requestedModel;
  if (!model && result.modelSelectionVerified === undefined) return undefined;
  return {
    requestedModel,
    resolvedModel,
    displayLabel: models?.models.find(m => m.id === model)?.label || model || undefined,
    verified: Boolean(result.modelSelectionVerified),
    ...(result.modelVerificationReason ? { warning: result.modelVerificationReason } : {}),
  };
}

/**
 * The replies whose model is as unconfirmed as that of the reply before (UX-08): the same agent, the same model and the
 * same reason. The first one says it, and a later one only in its details.
 */
export function repeatedModelWarnings(items: ThreadMessageItem[]): Set<string> {
  const repeated = new Set<string>();
  let before = "";
  for (const { id, title, modelProvenance: m } of items) {
    if (!m) continue;
    const state = m.verified ? "" : JSON.stringify([title, m.requestedModel, m.resolvedModel, m.warning]);
    if (state && state === before) repeated.add(id);
    before = state;
  }
  return repeated;
}

const statusOf = ({ outcome }: TurnResult): ThreadMessageItem["status"] => {
  if (outcome === "cancelled") return "cancelled";
  return outcome === "failed" || outcome === "stop_unconfirmed" ? "error" : "done";
};

/**
 * The messages after the turn has ended. The answer takes the place of its card. A proposed plan does too, and keeps the
 * text of the agent. If the card is not there any more, the answer comes last.
 */
export function withEndedTurn(
  items: ThreadMessageItem[],
  turn: SentTurn,
  result: TurnResult,
  elapsedMs: number,
): ThreadMessageItem[] {
  const { proposedPlan: plan, turnId, error, errorCode } = result;
  const at = items.findIndex(it => it.id === answerCardId(turn.turnId));
  const shown = at >= 0 ? items[at] : undefined;
  const body = wholeAnswer(shown?.body ?? "", result.text);
  const modelProvenance = provenanceOf(turn, result);
  const end = {
    body,
    status: statusOf(result),
    elapsedMs,
    ...(turnId ? { turnId } : {}),
    ...(modelProvenance ? { modelProvenance } : {}),
    retryContext: turn.retryContext,
  };
  const card: ThreadMessageItem = plan
    ? { id: `plan-${plan.planId}`, kind: "plan", title: plan.title, ...end, plan }
    : {
        ...(shown ?? { id: `turn-${turnId ?? turn.startedAt}`, kind: "assistant" }),
        title: modelProvenance?.displayLabel ? titleOf(turn, modelProvenance.displayLabel) : firstTitle(turn),
        ...end,
        // The result has the whole text.
        ...(shown && body === result.text ? { missingChars: undefined } : {}),
        ...(error?.trim() ? { errorMessage: error } : {}),
        ...(errorCode?.trim() ? { errorCode } : {}),
      };
  return shown ? items.map(it => (it === shown ? card : it)) : [...items, card];
}

/** The messages after an error: the turn has not begun, or nobody knows how it has ended. */
export const withFailedTurn = (
  items: ThreadMessageItem[],
  { turnId, retryContext }: SentTurn,
  errorMessage: string,
  elapsedMs: number,
): ThreadMessageItem[] =>
  items.map(it =>
    it.id === answerCardId(turnId) ? { ...it, status: "error", elapsedMs, errorMessage, retryContext } : it,
  );
