import type { ResearchThread } from "../../../../packages/contracts/src/browser.ts";

/**
 * Chats as the host sent them, but with the items of the window where a turn of this window is running. The items of a
 * turn are saved when it ends, so until then the host does not have the message of the user nor the answer so far. If they
 * were lost here, the end of the turn would also save the chat without them.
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
 * The answer that is saved at the end of a turn. The window gets no text of a turn while another project is open, so what
 * it has seen may lack a part; the result of the turn has all of it. After a change to another model the window has seen
 * more: also what the first one wrote.
 */
export const wholeAnswer = (seen: string, result: unknown): string =>
  typeof result === "string" && result.length > seen.length ? result : seen;
