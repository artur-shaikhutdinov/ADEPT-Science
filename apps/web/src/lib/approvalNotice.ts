import type { InboxItem } from "../../../../packages/contracts/src/browser.ts";
import type { MessageKey, Translate } from "../i18n/index.ts";
import { formatProjectDisplayName } from "./projectDisplay.ts";

/** What a click on a notification opens. Only IDs: the desktop main process hands them back as they are. */
export type ApprovalTarget = { projectId: string; threadId: string | null };

/** One OS notification, as the renderer asks the desktop main process for it. */
export type ApprovalNotice = ApprovalTarget & { title: string; body: string };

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
    // Decided meanwhile, here or elsewhere. The host also lists a request that it answers itself for a moment.
    const ids = new Set(waiting.map(i => i.id));
    for (const id of this.fresh.keys()) if (!ids.has(id)) this.fresh.delete(id);
    return this.fresh.size > 0;
  }

  /** The new approvals to tell the user about now, each only once; none while the user has the window in front. */
  take(focused: boolean): InboxItem[] {
    const items = focused ? [] : [...this.fresh.values()];
    this.fresh.clear();
    return items;
  }
}

// Whole names only. An ACP agent may send a title of its own as the tool name, with a command or a path in it.
const KINDS: ReadonlyArray<readonly [MessageKey, readonly string[]]> = [
  ["approval.kindCommand", ["commandexecution", "execute", "exec", "bash", "shell"]],
  ["approval.kindFiles", ["filechange", "edit", "multiedit", "write", "delete", "move", "apply_patch"]],
  ["approval.kindPermissions", ["permissions"]],
];

/** The kind of request in our own words. The name the agent gave is not shown: a locked screen may show the text. */
export function approvalKind(t: Translate, toolName: unknown): string {
  const name = String(toolName).toLowerCase();
  return t(KINDS.find(([, names]) => names.includes(name))?.[0] ?? "approval.kindOther");
}

const MAX_PROJECT = 60;
const MAX_LINES = 3;

function clip(text: string): string {
  const chars = [...text];
  return chars.length > MAX_PROJECT ? chars.slice(0, MAX_PROJECT - 1).join("") + "…" : text;
}

/** One notification for all of `items`: projects and kinds of request, nothing of their content. Null without items. */
export function approvalNotice(
  t: Translate,
  items: readonly InboxItem[],
  projects: Array<{ projectId: string; root: string }>,
): ApprovalNotice | null {
  const [first] = items;
  if (!first) return null;
  const byProject = new Map<string, Set<string>>();
  for (const item of items) {
    const name = clip(formatProjectDisplayName(item.projectRoot, projects));
    const kinds = byProject.get(name) ?? new Set();
    byProject.set(name, kinds.add(approvalKind(t, item.payload?.toolName)));
  }
  const lines = [...byProject].map(([name, kinds]) => `${name}: ${[...kinds].join(", ")}`);
  if (lines.length > MAX_LINES) lines.splice(MAX_LINES, Infinity, "…");
  return {
    title: items.length === 1 ? t("approval.inlineTitle") : t("approval.noticeSeveral", { count: items.length }),
    body: lines.join("\n"),
    projectId: first.projectId,
    threadId: first.targetThreadId ?? null,
  };
}
