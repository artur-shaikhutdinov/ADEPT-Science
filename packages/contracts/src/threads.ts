import type { ProposedPlan } from "./plan-gate.ts";

export type ThreadTriageBucket = "pinned" | "active" | "working" | "settled" | "archived";

export type ModelProvenance = {
  requestedModel?: string | null;
  resolvedModel?: string | null;
  displayLabel?: string;
  verified: boolean;
  warning?: string;
};

export type ThreadMessageItem = {
  id: string;
  kind: "user" | "assistant" | "cas" | "units" | "review" | "plan";
  title: string;
  body: string;
  titleKey?: string;
  titleParams?: Record<string, string | number>;
  bodyKey?: string;
  bodyParams?: Record<string, string | number>;
  metaKey?: string;
  metaParams?: Record<string, string | number>;
  tex?: string;
  passed?: boolean;
  attemptRefs?: string[];
  meta?: string;
  status?: "thinking" | "streaming" | "done" | "cancelled" | "error";
  startedAt?: number;
  elapsedMs?: number;
  plan?: ProposedPlan;
  errorMessage?: string;
  errorCode?: string;
  retryContext?: { prompt: string; mode: "plan" | "research" | "review" };
  modelProvenance?: ModelProvenance;
  /**
   * Host turn of the card; approvals of this turn are shown with it (UX-02). The message of the user that began the turn
   * has it too: under it the host saves the answer, so also when no window is there any more.
   */
  turnId?: string;
  /** How many characters are missing at the start of `body`, since the host keeps a limited part of the live text. */
  missingChars?: number;
};

/** Two versions of one message. A turn has one message of the user and one answer, whatever their IDs are. */
export const sameThreadItem = (a: ThreadMessageItem, b: ThreadMessageItem) =>
  a.id === b.id || (Boolean(a.turnId) && a.turnId === b.turnId && (a.kind === "user") === (b.kind === "user"));

/**
 * The messages `known` with those of `other` that are named in `changed`. The others in `other` never replace anything, and
 * one that is missing there stays. A new message goes before the next one that both lists have, else to the end.
 */
export function mergeThreadItems(
  known: readonly ThreadMessageItem[],
  other: readonly ThreadMessageItem[],
  changed: readonly string[],
): ThreadMessageItem[] {
  const out = [...known];
  other.forEach((item, i) => {
    // From a client or a file, so it can be anything.
    if (!item || typeof item !== "object" || !changed.includes(item.id)) return;
    const at = out.findIndex(it => sameThreadItem(it, item));
    if (at >= 0) {
      out[at] = item;
      return;
    }
    const next = other.slice(i + 1).find(later => out.some(it => it.id === later.id));
    out.splice(next ? out.findIndex(it => it.id === next.id) : out.length, 0, item);
  });
  return out;
}

/** Whether the chats of a project can be saved: the reason why not, or null. */
export type ChatsSaving = { notSaved: string | null };

export type ResearchThread = {
  threadId: string;
  projectId: string;
  title: string;
  /** The host has made this chat for a new project, and nobody has named it. A window shows a name in its language. */
  titleIsDefault?: true;
  triage: ThreadTriageBucket;
  items: ThreadMessageItem[];
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
};
