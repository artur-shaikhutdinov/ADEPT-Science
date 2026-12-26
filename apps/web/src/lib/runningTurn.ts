import type { ResearchThread, ThreadMessageItem } from "../../../../packages/contracts/src/browser.ts";

/**
 * Chats as the host sent them, but with the items of the window where a turn of this window is running. Its answer is
 * saved when it ends, so until then the host does not have the answer so far.
 */
export const withRunningItems = (
  answer: ResearchThread[],
  shown: ResearchThread[],
  isRunning: (threadId: string) => boolean,
): ResearchThread[] =>
  answer.map(th => {
    const own = isRunning(th.threadId) ? shown.find(s => s.threadId === th.threadId) : undefined;
    return own ? { ...th, items: own.items } : th;
  });

/**
 * What `thread.update` gets after a change of a chat, or null if there is nothing to save. The host takes only the changed
 * messages, so a list that is older than the saved one replaces nothing. An answer that is still being written is not saved.
 */
export function savedChange(
  before: ThreadMessageItem[],
  after: ThreadMessageItem[],
): { items: ThreadMessageItem[]; changed: string[] } | null {
  const items = after.filter(it => it.status !== "thinking" && it.status !== "streaming");
  const known = new Set(before);
  const changed = items.filter(it => !known.has(it)).map(it => it.id);
  return changed.length ? { items, changed } : null;
}

/**
 * The answer that is saved at the end of a turn. The window gets no text of a turn while another project is open, so what
 * it has seen may lack a part; the result of the turn has all of it. After a change to another model the window has seen
 * more: also what the first one wrote.
 */
export const wholeAnswer = (seen: string, result: unknown): string =>
  typeof result === "string" && result.length > seen.length ? result : seen;
