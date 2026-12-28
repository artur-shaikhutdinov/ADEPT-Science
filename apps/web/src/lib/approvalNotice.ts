import type { ClientApprovalDecision, InboxItem, ToolKind } from "../../../../packages/contracts/src/browser.ts";
import type { MessageKey, Translate } from "../i18n/index.ts";
import { environmentToShow, inboxApproval, toolKindText } from "./approvals.ts";
import { formatProjectDisplayName } from "./projectDisplay.ts";

/** What a click on a notification opens; null is Needs You. The desktop main process hands the IDs back as they are. */
export type ApprovalTarget = { projectId: string; threadId: string | null } | null;

/** A decision that the user made in a notification. */
export type ApprovalClick = {
  projectId: string;
  threadId: string | null;
  approvalId: string;
  decision: ClientApprovalDecision;
  reason: string | null;
};

/** What the renderer asks the desktop main process to show. It decides which buttons an approval gets. */
export type ApprovalNotices = {
  notices: Array<{
    id: string;
    projectId: string;
    threadId: string | null;
    approvalId: string;
    title: string;
    context: string;
    brief: string;
    tool: string;
    summary: string;
    kind: string | null;
    /** False if the request has more than this. It cannot be allowed in the notification then. */
    whole: boolean;
  }>;
  others: { title: string; body: string; ids: string[] } | null;
  locked: { title: string; ids: string[] };
  labels: Record<"tool" | "request" | "requestClipped" | "reason" | "open" | ClientApprovalDecision, string>;
};

export const waitingApprovals = (inbox: readonly InboxItem[]) => inbox.filter(i => i.kind === "approval");

/** "(2) ADEPT Science" while approvals wait, else the plain name. */
export function windowTitle(t: Translate, waiting: number): string {
  return waiting > 0 ? t("app.titleWaiting", { count: waiting }) : t("app.title");
}

/**
 * Finds the approvals that are news to the user (#111). It gets every inbox list of the window, in order.
 *
 * The first list after the start or after a lost connection shows what was waiting already, so it is no news. An approval
 * that is older than that list is none either: it appears when a project with an undecided one is opened.
 */
export class ApprovalWatch {
  private readonly seen = new Set<string>();
  private readonly fresh = new Map<string, InboxItem>();
  private readonly told = new Map<string, InboxItem>();
  private since: number | null = null;

  /** The connection is lost: the next list is a first one again. */
  reset() {
    this.since = null;
    this.fresh.clear();
  }

  /** Takes a new list. True when something waits for `take`. */
  receive(inbox: readonly InboxItem[], now: number): boolean {
    const waiting = waitingApprovals(inbox);
    const first = this.since === null;
    this.since ??= now;
    for (const item of waiting) {
      if (this.seen.has(item.id)) continue;
      this.seen.add(item.id);
      if (!first && !(Date.parse(item.createdAt ?? "") < this.since)) this.fresh.set(item.id, item);
    }
    // Decided meanwhile, here or elsewhere.
    const ids = new Set(waiting.map(i => i.id));
    for (const list of [this.fresh, this.told]) for (const id of list.keys()) if (!ids.has(id)) list.delete(id);
    return this.fresh.size > 0;
  }

  /** The new approvals to tell the user about now, each only once. `quiet`: none, and they are not made up for later. */
  take(quiet: boolean): InboxItem[] {
    const items = quiet ? [] : [...this.fresh.values()];
    for (const item of items) this.told.set(item.id, item);
    this.fresh.clear();
    return items;
  }

  /** The user turned the notifications off or on: nothing that waits now is told later. */
  forget() {
    this.fresh.clear();
    this.told.clear();
  }

  /** All that the user was told about and that still waits. */
  waitingTold(): InboxItem[] {
    return [...this.told.values()];
  }

  /** The screen is unlocked: what still waits was taken off the screen, or shown without its content. */
  tellAgain(): boolean {
    for (const item of this.told.values()) this.fresh.set(item.id, item);
    return this.fresh.size > 0;
  }
}

// Whole names only. An ACP agent may send a title of its own as the tool name, with a command or a path in it.
const KINDS: ReadonlyArray<readonly [MessageKey, readonly string[]]> = [
  ["approval.kindCommand", ["commandexecution", "execute", "exec", "bash", "shell"]],
  ["approval.kindFiles", ["filechange", "edit", "multiedit", "write", "delete", "move", "apply_patch"]],
  ["approval.kindPermissions", ["permissions"]],
];

const STATED: Partial<Record<ToolKind, MessageKey>> = {
  execute: "approval.kindCommand",
  edit: "approval.kindFiles",
  delete: "approval.kindFiles",
  move: "approval.kindFiles",
};

/**
 * The kind of request in our own words, for a system where the text may stand on a locked screen. The name is a guess for
 * agents that state no kind; of a tool with another kind it says only whether it asks for permissions.
 */
export function approvalKind(t: Translate, toolName: unknown, toolKind?: ToolKind): string {
  const stated = toolKind && STATED[toolKind];
  if (stated) return t(stated);
  const name = String(toolName).toLowerCase();
  const guess = KINDS.find(([, names]) => names.includes(name))?.[0];
  return t(guess && (!toolKind || guess === "approval.kindPermissions") ? guess : "approval.kindOther");
}

const MAX_PROJECT = 40;
const MAX_NOTICES = 3;
/** Far more than a notification shows. A longer text is seen as cut off there, so it gets no buttons to allow it. */
const MAX_AGENT_TEXT = 2000;

function clip(text: string): string {
  const chars = [...text];
  return chars.length > MAX_PROJECT ? chars.slice(0, MAX_PROJECT - 1).join("") + "…" : text;
}

/** One notification for each of `items`, up to three, and one for the rest. `told`: all that the user was told about. */
export function approvalNotices(
  t: Translate,
  items: readonly InboxItem[],
  told: readonly InboxItem[],
  projects: Parameters<typeof formatProjectDisplayName>[2],
): ApprovalNotices | null {
  if (!items.length) return null;
  const rest = items.slice(MAX_NOTICES);
  return {
    notices: items.slice(0, MAX_NOTICES).map(item => {
      const approval = inboxApproval(item);
      const { approvalId, toolName, toolKind, summary, permissionMode } = approval;
      const project = clip(formatProjectDisplayName(t, item.projectRoot, projects));
      return {
        id: item.id,
        projectId: item.projectId,
        threadId: item.targetThreadId ?? null,
        approvalId,
        title: t("approval.inlineTitle"),
        context: permissionMode ? `${project} · ${permissionMode}` : project,
        brief: `${project}: ${approvalKind(t, toolName, toolKind)}`,
        tool: toolName.slice(0, MAX_AGENT_TEXT),
        summary: summary.slice(0, MAX_AGENT_TEXT),
        kind: toolKindText(t, toolKind),
        // The notification has no place for an environment, so the user could not see that it is another computer.
        whole: !approval.permissions && environmentToShow(approval.environment) === undefined,
      };
    }),
    others: rest.length
      ? {
          title: t("approval.noticeOthers", { count: rest.length }),
          body: t("approval.noticeOthersHint"),
          ids: rest.map(i => i.id),
        }
      : null,
    locked: {
      title: told.length > 1 ? t("approval.noticeSeveral", { count: told.length }) : t("approval.inlineTitle"),
      ids: told.map(i => i.id),
    },
    labels: {
      tool: t("approval.noticeTool"),
      request: t("approval.noticeRequest"),
      requestClipped: t("approval.noticeRequestClipped"),
      reason: t("approval.noticeReason"),
      "allow-once": t("rail.allowOnce"),
      "allow-session": t("rail.allowSession"),
      deny: t("rail.deny"),
      open: t("approval.noticeOpen"),
    },
  };
}
