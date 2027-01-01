import type {
  PermissionMode,
  ProposedPlan,
  RpcParamsOf,
  RpcResultOf,
} from "../../../../packages/contracts/src/index.ts";
import { chatOfPlan } from "../store/useAppStore.ts";
import type { Command } from "./dispatcher.ts";
import { makeSessionKey, type ThreadSessionRegistry } from "./sessionRegistry.ts";

// Turns of agents. Each names its chat and its agent, so nothing here depends on what is open.

/** The agent of a turn. An empty `model` is the default one of the agent. */
export type TurnAgent = { worktreeId?: string; profileId: string; model: string; permissionMode: PermissionMode };

type Message = Pick<
  RpcParamsOf<"harness.turn.send">,
  "turnId" | "taskId" | "prompt" | "mode" | "mutating" | "agentLang" | "manuscriptLang"
>;

export const sessionKeyOf = (projectId: string, threadId: string, agent: TurnAgent) =>
  makeSessionKey(projectId, threadId, agent.profileId, agent.model, agent.permissionMode, agent.worktreeId);

/** The session of the chat with this agent, which may still run, or a new one. */
const startSession = async (
  { send }: Command,
  registry: ThreadSessionRegistry,
  threadId: string,
  { profileId, model, permissionMode, worktreeId }: TurnAgent,
) => {
  const params = {
    ...(worktreeId ? { worktreeId } : {}),
    threadId,
    profileId,
    model: model || null,
    permissionMode,
    allowUnverifiedAuth: true,
  };
  const { sessionId, origin, effectiveTransport } = await send("harness.session.start", params);
  // An agent that is started anew for each turn never knows the one before.
  if (origin === "new" || effectiveTransport === "stream-json") registry.unaware.add(sessionId);
  return { sessionId, isNew: origin !== "live" };
};

/**
 * Sends a message to the session that the chat has with this agent, or to a new one, and resolves when the turn has ended.
 * An approved plan goes to the session that it was approved for. `begins` is called just before the message is sent.
 */
export async function sendTurn(
  command: Command,
  registry: ThreadSessionRegistry,
  threadId: string,
  agent: TurnAgent,
  message: Message,
  begins: (sessionId: string) => void,
  approved?: ProposedPlan,
  isCancelled?: () => boolean,
): Promise<RpcResultOf<"harness.turn.send">> {
  const { projectId, send } = command;
  let sessionId = approved?.approvalScope?.sessionId;
  if (!sessionId) {
    if (registry.hasSessions(projectId, threadId)) {
      // The turn must go to a session that really has the mode the composer shows.
      const { sessions } = await send("harness.session.list");
      registry.refileThread(projectId, threadId, sessions);
    }
    const key = sessionKeyOf(projectId, threadId, agent);
    sessionId = registry.getSession(key) ?? (await startSession(command, registry, threadId, agent)).sessionId;
    registry.setSession(key, sessionId);
  }
  if (isCancelled?.()) {
    return {
      sessionId,
      turnId: message.turnId ?? "",
      outcome: "cancelled",
      text: "",
    };
  }
  begins(sessionId);
  return await send("harness.turn.send", {
    ...message,
    sessionId,
    threadId,
    ...(approved
      ? {
          taskId: approved.taskId || message.taskId,
          mutating: true,
          approvedPlanId: approved.planId,
          approvedPlanRevision: approved.revision,
          approvedPlanDigest: approved.planDigest,
        }
      : {}),
    ...(agent.model ? { pinnedModel: agent.model } : {}),
    awaitCompletion: true,
  });
}

/** The chat of a plan, its session or its agent is not the one that the plan was made with, or is busy. */
export class PlanSessionConflict extends Error {}

/**
 * Approves a plan and runs it in its own chat, also if the user goes to another chat or project meanwhile: they have
 * decided with the click. `agent` is what the composer showed at that moment, and has to be the agent, the model and the
 * permission mode of the plan. A chat with an active turn, or one that is archived, does not get the plan.
 *
 * The card shows the plan as the host has it, so after an error the user can approve it again. That also goes for one that
 * is approved but has not run.
 */
export async function approvePlan(
  command: Command,
  registry: ThreadSessionRegistry,
  plan: ProposedPlan,
  agent: TurnAgent,
  { show, run }: { show: (change: Partial<ProposedPlan>) => void; run: (approved: ProposedPlan) => Promise<void> },
): Promise<void> {
  const { projectId, send } = command;
  const { planId, threadId } = plan;
  if (registry.runningPlans.has(planId)) return;
  registry.runningPlans.add(planId);
  const checkChat = () => {
    const own = plan.projectId === projectId && chatOfPlan(projectId, planId)?.threadId === threadId;
    if (!threadId || !own || registry.getActiveTurn(projectId, threadId)) throw new PlanSessionConflict();
    return threadId;
  };
  /** Null if the host does not answer. */
  const planOnHost = () =>
    send("harness.plan.list").then(
      ({ plans }) => ({ plan: plans.find(pl => pl.planId === planId) }),
      () => null,
    );
  /** The session that was started only for this plan. */
  let started: string | undefined;
  try {
    const chatId = checkChat();
    // A renderer restart clears the local registry, but the host may still own the original transport.
    const { sessions } = await send("harness.session.list");
    const source = sessions.find(session => session.sessionId === plan.sessionId);
    if (
      !source ||
      source.worktreeId !== agent.worktreeId ||
      source.profileId !== agent.profileId ||
      source.model !== (agent.model || null) ||
      source.permissionMode !== agent.permissionMode ||
      source.activeTurnId
    )
      throw new PlanSessionConflict();
    let { sessionId } = source;
    if (!source.live) {
      const session = await startSession(command, registry, chatId, agent);
      sessionId = session.sessionId;
      if (session.isNew) started = sessionId;
    }
    checkChat();
    const approved = await send("harness.plan.approve", {
      planId,
      sessionId,
      ...(plan.revision !== undefined ? { expectedRevision: plan.revision } : {}),
      ...(plan.planDigest ? { expectedDigest: plan.planDigest } : {}),
    }).catch(async err => {
      // The host may have approved it before the answer was lost, or somebody else has changed it.
      const latest = await planOnHost();
      // Without an answer the card stays as it is.
      if (latest) show(latest.plan ?? { status: "aborted" });
      throw err;
    });
    try {
      if (approved.approvalScope?.sessionId !== sessionId) throw new PlanSessionConflict();
      // A message may have been sent in the chat meanwhile.
      checkChat();
      registry.setSession(sessionKeyOf(projectId, chatId, agent), sessionId);
      started = undefined;
      show({ ...approved, status: "executing" });
      await run(approved);
    } finally {
      // Its turn may have been refused, and then it is still approved.
      show((await planOnHost())?.plan ?? approved);
    }
  } catch (err) {
    // Nobody would use it: the chat does not know it.
    if (started) await send("harness.session.close", { sessionId: started }).catch(() => {});
    throw err;
  } finally {
    registry.runningPlans.delete(planId);
  }
}
