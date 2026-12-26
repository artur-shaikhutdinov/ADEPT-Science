import {
  requestedEnvironmentOf,
  requestedPermissionsOf,
  toolKindOf,
  type ApprovalDecision,
  type ApprovalHistoryItem,
  type ApprovalNarrowing,
  type AutomaticApproval,
  type InboxItem,
  type RequestedPermission,
  type ThreadMessageItem,
  type ToolKind,
} from "../../../../packages/contracts/src/browser.ts";
import type { MessageKey, Translate } from "../i18n/index.ts";

/** One harness approval as the chat shows it: pending (actions) or decided (compact record). */
export type ApprovalView = {
  approvalId: string;
  turnId?: string;
  sessionId?: string;
  toolName: string;
  toolKind?: ToolKind;
  summary: string;
  permissions?: RequestedPermission[];
  environment?: string | null;
  permissionMode?: string;
  requestedAt?: string;
  pending: boolean;
  decision?: ApprovalDecision;
  automatic?: AutomaticApproval;
  narrowedBy?: ApprovalNarrowing;
  reason?: string;
  decidedBy?: string;
  decidedAt?: string;
};

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

const KIND_KEY: Record<ToolKind, MessageKey> = {
  read: "approval.toolKindRead",
  edit: "approval.toolKindEdit",
  delete: "approval.toolKindDelete",
  move: "approval.toolKindMove",
  search: "approval.toolKindSearch",
  execute: "approval.toolKindExecute",
  think: "approval.toolKindThink",
  fetch: "approval.toolKindFetch",
  switch_mode: "approval.toolKindSwitchMode",
  other: "approval.toolKindOther",
};

/** The kind of the tool, as a statement of the agent: nothing checks it, so it must not read like one of ours. */
export function toolKindText(t: Translate, raw: unknown): string | null {
  const kind = toolKindOf(raw);
  return kind ? t("approval.toolKindStated", { kind: t(KIND_KEY[kind]) }) : null;
}

export const permissionText = (t: Translate, access: RequestedPermission["access"]): string =>
  t(
    access === "network"
      ? "approval.permissionNetwork"
      : access === "read"
        ? "approval.permissionRead"
        : "approval.permissionWrite",
  );

/**
 * A text of the agent with a mark for each control, direction or invisible character and each odd space (the characters
 * that `readable` in apps/desktop takes as not exact), so that a path cannot look like another one.
 */
export const visibleText = (raw: string): string =>
  raw.replace(
    /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/gu,
    c => `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`,
  );

/**
 * How Codex, the only agent that names one, calls the computer it runs on (`LOCAL_ENVIRONMENT_ID` in openai/codex f8cc658d,
 * codex-rs/exec-server; no other environment may have this name). It always sends a name; null comes from a version that
 * has none, or from something else that speaks its protocol, so it does not prove that the environment is this one.
 */
const LOCAL_ENVIRONMENT = "local";

/** What to say about the environment of a request: its name, null if it has none, undefined if there is no need. */
export const environmentToShow = (environment: string | null | undefined): string | null | undefined =>
  environment === LOCAL_ENVIRONMENT ? undefined : environment && visibleText(environment);

/** Host approval ID of a Needs you approval item. */
export function inboxApprovalId(item: InboxItem): string {
  return str(item.payload?.approvalId) ?? item.id.replace(/^[^:]+::approval:/, "").replace(/^approval:/, "");
}

/** A waiting approval of Needs you, as the chat shows it. */
export function inboxApproval(item: InboxItem): ApprovalView {
  return {
    approvalId: inboxApprovalId(item),
    turnId: str(item.payload?.turnId),
    sessionId: str(item.payload?.sessionId),
    toolName: str(item.payload?.toolName) ?? "tool",
    toolKind: toolKindOf(item.payload?.toolKind),
    summary: str(item.payload?.scopeSummary) ?? item.summary,
    permissions: requestedPermissionsOf(item.payload?.permissions),
    environment: requestedEnvironmentOf(item.payload?.environment),
    permissionMode: str(item.payload?.permissionMode),
    requestedAt: item.createdAt,
    pending: true,
  };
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
        toolKind: a.toolKind,
        summary: a.summary,
        permissions: a.permissions,
        environment: a.environment,
        permissionMode: a.permissionMode,
        requestedAt: a.requestedAt,
        pending: false,
        decision: a.decision,
        automatic: a.automatic,
        narrowedBy: a.narrowedBy,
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
        toolKind: a.toolKind,
        summary: a.summary,
        permissions: a.permissions,
        environment: a.environment,
        permissionMode: a.permissionMode,
        requestedAt: a.requestedAt,
        pending: true,
      });
    }
  }
  for (const [approvalId, item] of pending) {
    if (!seen.has(approvalId)) out.push(inboxApproval(item));
  }
  return out;
}

/** What the host answered by itself. Never a request that waits, and never a decision of the user. */
const foldable = (a: ApprovalView) => (!a.pending && a.decision === "allow-session" ? a.automatic : undefined);

/**
 * The approvals of one card, where each run of automatic answers is one entry that the chat shows as one line.
 *
 * Everything else ends a run: a decision of the user, a request that waits, another reason of the host, another turn. The
 * order stays the one in which the agent asked, so a refusal is neither inside a run nor moved away from what came before
 * and after it. The first approval of a run never changes while the run grows.
 */
export function foldApprovals(approvals: readonly ApprovalView[]): ApprovalView[][] {
  const runs: ApprovalView[][] = [];
  for (const a of approvals) {
    const run = runs.at(-1);
    const why = foldable(a);
    if (run && why && why === foldable(run[0]) && a.turnId === run[0].turnId) run.push(a);
    else runs.push([a]);
  }
  return runs;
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
