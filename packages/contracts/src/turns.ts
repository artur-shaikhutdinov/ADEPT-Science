import type { PermissionMode, ApprovalDecision, ToolKind, RequestedPermission } from "./approvals.ts";
import type { ProposedPlan } from "./plan-gate.ts";

export type TurnOutcome = "completed" | "cancelled" | "failed" | "stop_unconfirmed";

export type TokenUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
};

/** A message that waits for the end of the running turn. Its agent has not got it, so the user can still take it back. */
export type QueuedTurnItem = {
  queueId: string;
  sessionId: string;
  /** The turn that it becomes. */
  turnId: string;
  /** Null if its client named no chat. */
  threadId: string | null;
  profileId: string;
  prompt: string;
  mode?: "research" | "plan" | "review";
  pinnedModel?: string | null;
  enqueuedAt: string;
};

export type ThreadLease = {
  leaseId: string;
  sessionId: string;
  clientId: string;
  acquiredAt: string;
};

export type NormalizedTurnEvent =
  | {
      type: "session.started";
      sessionId: string;
      profileId: string;
      model: string | null;
      permissionMode: PermissionMode;
    }
  /**
   * With `threadId`, for a turn of a chat, the host has already saved a message that was queued or steered. It tells a
   * window of a turn that it did not send itself.
   */
  | ({ type: "turn.started"; sessionId: string; turnId: string } & Partial<
      Pick<RunningTurn, "threadId" | "profileId" | "startedAt">
    >)
  /** `offset` is the length of the text of this turn before it, so that a client can join it to a `RunningTurn`. */
  | { type: "text.delta"; sessionId: string; turnId: string; text: string; offset?: number }
  | { type: "tool.call"; sessionId: string; turnId: string; toolCallId: string; name: string; input?: unknown }
  | { type: "tool.result"; sessionId: string; turnId: string; toolCallId: string; status: string; output?: unknown }
  | { type: "diff.updated"; sessionId: string; turnId: string; diff: string; files?: string[] }
  | { type: "plan.proposed"; sessionId: string; turnId: string; plan: ProposedPlan }
  | { type: "turn.queued"; sessionId: string; queueId: string; position: number }
  /** All messages that wait in the session now, in their order. One that is gone was removed, or its turn has come. */
  | { type: "queue.changed"; sessionId: string; queue: QueuedTurnItem[] }
  | {
      type: "approval.requested";
      sessionId: string;
      turnId: string;
      approvalId: string;
      toolName: string;
      toolKind?: ToolKind;
      summary: string;
      permissions?: RequestedPermission[];
      environment?: string | null;
    }
  | {
      type: "approval.resolved";
      sessionId: string;
      turnId: string;
      approvalId: string;
      decision: ApprovalDecision;
      reason?: string;
    }
  | { type: "usage.reported"; sessionId: string; turnId: string; usage: TokenUsage }
  | { type: "turn.completed"; sessionId: string; turnId: string; outcome: TurnOutcome; text: string; error?: string }
  /**
   * The turn is over, and the journal does not say so: its message waited in the queue and was never sent, or its end could
   * not be saved. The host has put the message and the reason into the chat before this event.
   */
  | ({ type: "turn.unrecorded" } & Pick<RunningTurn, "sessionId" | "turnId" | "threadId" | "profileId" | "startedAt">);

/**
 * A turn that runs while a client subscribes to the events, with its text so far. The first event after the answer goes on
 * where `text` ends. As all live text it is provisional and never evidence. The host keeps a limited part of it: if
 * `textStart` is not 0, as many characters are missing before `text`; only the end of the turn brings all of them.
 */
export type RunningTurn = {
  sessionId: string;
  turnId: string;
  /** Null if its client named no chat. */
  threadId: string | null;
  profileId: string;
  startedAt: number;
  textStart: number;
  text: string;
};
