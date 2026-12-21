import type {
  ApprovalDecision,
  ApprovalHistoryItem,
  InboxItem,
  ThreadMessageItem,
} from "../../../../packages/contracts/src/browser.ts";

/** One harness approval as the chat shows it: pending (actions) or decided (compact record). */
export type ApprovalView = {
  approvalId: string;
  turnId?: string;
  sessionId?: string;
  toolName: string;
  summary: string;
  permissionMode?: string;
  requestedAt?: string;
  pending: boolean;
  decision?: ApprovalDecision;
  reason?: string;
  decidedBy?: string;
  decidedAt?: string;
};

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** Host approval ID of a Needs you approval item. */
export function inboxApprovalId(item: InboxItem): string {
  return str(item.payload?.approvalId) ?? item.id.replace(/^[^:]+::approval:/, "").replace(/^approval:/, "");
}

/**
 * The approvals of one thread, for the chat.
 *
 * Needs you (the host inbox) decides what is pending, so the chat and the rail always agree on the same host
 * approval IDs, also after a reconnect. The journal history (`harness.approval.list`) gives the decided records.
 * An approval the history still shows as pending but the inbox no longer lists is being resolved and is left out
 * until the next refresh.
 */
export function threadApprovals(
  history: readonly ApprovalHistoryItem[],
  inbox: readonly InboxItem[],
  projectId: string,
  threadId: string,
): ApprovalView[] {
  const pending = new Map<string, InboxItem>();
  for (const item of inbox) {
    if (item.kind !== "approval" || item.projectId !== projectId) continue;
    if (str(item.payload?.threadId) !== threadId) continue;
    pending.set(inboxApprovalId(item), item);
  }
  const out: ApprovalView[] = [];
  const seen = new Set<string>();
  for (const a of history) {
    if (a.threadId !== undefined && a.threadId !== threadId) continue;
    seen.add(a.approvalId);
    if (a.decision) {
      out.push({
        approvalId: a.approvalId,
        turnId: a.turnId,
        sessionId: a.sessionId,
        toolName: a.toolName,
        summary: a.summary,
        permissionMode: a.permissionMode,
        requestedAt: a.requestedAt,
        pending: false,
        decision: a.decision,
        reason: a.reason,
        decidedBy: a.decidedBy,
        decidedAt: a.decidedAt,
      });
    } else if (pending.has(a.approvalId)) {
      out.push({
        approvalId: a.approvalId,
        turnId: a.turnId,
        sessionId: a.sessionId,
        toolName: a.toolName,
        summary: a.summary,
        permissionMode: a.permissionMode,
        requestedAt: a.requestedAt,
        pending: true,
      });
    }
  }
  for (const [approvalId, item] of pending) {
    if (seen.has(approvalId)) continue;
    out.push({
      approvalId,
      turnId: str(item.payload?.turnId),
      sessionId: str(item.payload?.sessionId),
      toolName: str(item.payload?.toolName) ?? "tool",
      summary: str(item.payload?.scopeSummary) ?? item.summary,
      permissionMode: str(item.payload?.permissionMode),
      requestedAt: item.createdAt,
      pending: true,
    });
  }
  return out;
}

/**
 * Which chat card shows which approval: the card of the same host turn, else (for a pending approval) the turn
 * that is still running and whose host turn is not known yet. The rest is shown after the last card.
 */
export function placeApprovals(
  items: readonly ThreadMessageItem[],
  approvals: readonly ApprovalView[],
): { byCard: Map<string, ApprovalView[]>; unplaced: ApprovalView[] } {
  const cardByTurn = new Map<string, string>();
  for (const item of items) if (item.turnId) cardByTurn.set(item.turnId, item.id);
  const working = [...items].reverse().find(i => i.status === "thinking" || i.status === "streaming");
  const byCard = new Map<string, ApprovalView[]>();
  const unplaced: ApprovalView[] = [];
  for (const a of approvals) {
    const cardId =
      (a.turnId ? cardByTurn.get(a.turnId) : undefined) ??
      (a.pending && working && !working.turnId ? working.id : undefined);
    if (!cardId) {
      unplaced.push(a);
      continue;
    }
    const list = byCard.get(cardId);
    if (list) list.push(a);
    else byCard.set(cardId, [a]);
  }
  return { byCard, unplaced };
}
