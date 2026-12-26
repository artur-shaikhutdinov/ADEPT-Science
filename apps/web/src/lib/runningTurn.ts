import {
  mergeThreadItems,
  sameThreadItem,
  type ResearchThread,
  type ThreadMessageItem,
} from "../../../../packages/contracts/src/browser.ts";

/** The part of the text of a turn that is known: `text`, and that it begins at the offset `textStart`. */
export type LiveText = { textStart: number; text: string };

/**
 * Joins the text at `offset` to what is known. What is known already is left out, so it does not matter whether a text
 * comes twice: as an event and in the text that the host has kept. If something between the two is missing, the older part
 * goes: the text then begins later, and `textStart` says so. A host from before the offsets sends its events once.
 */
export function joinText(known: LiveText, text: string, offset = known.textStart + known.text.length): LiveText {
  const end = known.textStart + known.text.length;
  if (offset > end) return { textStart: offset, text };
  return { textStart: known.textStart, text: known.text + text.slice(end - offset) };
}

/** What a chat shows of a running turn. */
type ShownTurn = { cardId: string; turnId: string; startedAt: number; live: LiveText };

/** An answer that is still being written. */
const isUnfinished = (it: ThreadMessageItem) => it.status === "thinking" || it.status === "streaming";

const isAnswer = (it: ThreadMessageItem, turnId: string) => it.kind !== "user" && it.turnId === turnId;

/** Whether the chat has the answer of this turn, or an earlier end of it. */
export const hasAnswer = (items: readonly ThreadMessageItem[], turnId: string) =>
  items.some(it => isAnswer(it, turnId) && !isUnfinished(it));

/**
 * The messages with the card of a running turn and its text so far. Without the message that began the turn, this chat does
 * not show it: another client has sent it, for example.
 */
export function withRunningCard(items: ThreadMessageItem[], turn: ShownTurn, title: string): ThreadMessageItem[] {
  const { cardId, turnId, startedAt, live } = turn;
  const shown = items.find(it => it.id === cardId);
  const asked = items.findIndex(it => it.kind === "user" && it.turnId === turnId);
  if (!shown && asked < 0) return items;
  const card: ThreadMessageItem = {
    ...(shown ?? { id: cardId, kind: "assistant", title, startedAt, turnId }),
    body: live.text,
    status: live.textStart || live.text ? "streaming" : "thinking",
    ...(live.textStart ? { missingChars: live.textStart } : {}),
  };
  return shown ? items.map(it => (it === shown ? card : it)) : items.toSpliced(asked + 1, 0, card);
}

/**
 * The messages after a turn whose end this window has missed and whose answer the host does not have, since the host was
 * stopped, for example. Both messages of the turn are new objects: neither may have been saved.
 */
export const withLostAnswer = (items: ThreadMessageItem[], turnId: string, errorMessage: string): ThreadMessageItem[] =>
  items.map(it => {
    if (it.turnId !== turnId) return it;
    return it.kind === "user" ? { ...it } : { ...it, status: "error", errorMessage };
  });

/**
 * What a window shows of a chat, with what only the host has: a message that was queued or steered, and the answer of a
 * turn that has ended meanwhile. The card of the running turn stays, for the host does not have its text so far.
 */
export function withSavedItems(
  shown: ThreadMessageItem[],
  saved: ThreadMessageItem[],
  runningTurnId: string | undefined,
): ThreadMessageItem[] {
  const news = saved.filter(it => {
    const own = shown.find(s => sameThreadItem(s, it));
    return !own || (isUnfinished(own) && own.turnId !== runningTurnId);
  });
  return news.length
    ? mergeThreadItems(
        shown,
        saved,
        news.map(it => it.id),
      )
    : shown;
}

/** Chats as the host sent them, but where a turn is running, with the items of the window. */
export const withRunningItems = (
  answer: ResearchThread[],
  shown: ResearchThread[],
  runningTurnId: (threadId: string) => string | undefined,
): ResearchThread[] =>
  answer.map(th => {
    const turnId = runningTurnId(th.threadId);
    const own = turnId ? shown.find(s => s.threadId === th.threadId) : undefined;
    return own ? { ...th, items: withSavedItems(own.items, th.items, turnId) } : th;
  });

/**
 * What `thread.update` gets after a change of a chat, or null if there is nothing to save. The host takes only the changed
 * messages, so a list that is older than the saved one replaces nothing. An answer that is still being written is not saved.
 */
export function savedChange(
  before: ThreadMessageItem[],
  after: ThreadMessageItem[],
): { items: ThreadMessageItem[]; changed: string[] } | null {
  const items = after.filter(it => !isUnfinished(it));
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
