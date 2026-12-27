import type {
  PermissionMode,
  ProposedPlan,
  RpcParamsOf,
  RpcResultOf,
} from "../../../../packages/contracts/src/index.ts";
import type { Command } from "./dispatcher.ts";
import { makeSessionKey, type ThreadSessionRegistry } from "./sessionRegistry.ts";

// Turns of agents. Each names its chat and its agent, so nothing here depends on what is open.

/** The agent of a turn. An empty `model` is the default one of the agent. */
export type TurnAgent = { profileId: string; model: string; permissionMode: PermissionMode };

type Message = Pick<
  RpcParamsOf<"harness.turn.send">,
  "turnId" | "taskId" | "prompt" | "mode" | "mutating" | "agentLang" | "manuscriptLang"
>;

export const sessionKeyOf = (projectId: string, threadId: string, agent: TurnAgent) =>
  makeSessionKey(projectId, threadId, agent.profileId, agent.model, agent.permissionMode);

const startSession = async ({ send }: Command, { profileId, model, permissionMode }: TurnAgent) => {
  const params = { profileId, model: model || null, permissionMode, allowUnverifiedAuth: true };
  return (await send("harness.session.start", params)).sessionId;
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
    sessionId = registry.getSession(key) ?? (await startSession(command, agent));
    registry.setSession(key, sessionId);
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
