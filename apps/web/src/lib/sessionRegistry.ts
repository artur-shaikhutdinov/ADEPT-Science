import type { PermissionMode, ResearchThread, RunningTurn } from "../../../../packages/contracts/src/browser.ts";
import { hasAnswer, joinText, type LiveText } from "./runningTurn.ts";

export type ActiveTurnRecord = {
  projectId: string;
  threadId: string;
  cardId: string;
  sessionId: string;
  startedAt: number;
  profileId: string;
  turnId: string;
  /** What this window has of the text of the turn. */
  live: LiveText;
  /**
   * This window waits for the answer of `harness.turn.send`, and only that ends the turn here. If it was loaded again or
   * lost the connection meanwhile, that answer never comes, and the host says when the turn has ended.
   */
  awaited: boolean;
  /** The host has said so. */
  ended?: boolean;
};

export const answerCardId = (turnId: string) => `turn-${turnId}`;

export function makeThreadKey(projectId: string, threadId: string): string {
  return `${projectId}::${threadId}`;
}

export function makeSessionKey(
  projectId: string,
  threadId: string,
  profileId: string,
  modelPin: string,
  permissionMode: PermissionMode,
): string {
  return `${projectId}::${threadId}::${profileId}::${modelPin.trim() || "default"}::${permissionMode}`;
}

/**
 * Pure, browser-safe registry isolating harness sessions and active turns per
 * (projectId, threadId, profileId, modelPin, permissionMode) tuple.
 */
export class ThreadSessionRegistry {
  private readonly sessionByKey = new Map<string, string>();
  private readonly activeTurnByThread = new Map<string, ActiveTurnRecord>();

  getSession(key: string): string | undefined {
    return this.sessionByKey.get(key);
  }

  setSession(key: string, sessionId: string): void {
    this.sessionByKey.set(key, sessionId);
  }

  deleteSession(key: string): boolean {
    return this.sessionByKey.delete(key);
  }

  hasSessions(projectId: string, threadId: string): boolean {
    const prefix = `${projectId}::${threadId}::`;
    return [...this.sessionByKey.keys()].some(k => k.startsWith(prefix));
  }

  /**
   * The host may have lowered a session since it was filed here. File each session of the thread under the mode that the
   * host reports. A session that is already filed under that mode keeps its place.
   */
  refileThread(
    projectId: string,
    threadId: string,
    sessions: ReadonlyArray<{ sessionId: string; permissionMode: PermissionMode }>,
  ): void {
    const prefix = `${projectId}::${threadId}::`;
    const modes = new Map(sessions.map(s => [s.sessionId, s.permissionMode]));
    for (const [key, sid] of [...this.sessionByKey]) {
      const mode = modes.get(sid);
      if (!mode || !key.startsWith(prefix)) continue;
      const actual = key.slice(0, key.lastIndexOf("::") + 2) + mode;
      if (actual === key) continue;
      this.sessionByKey.delete(key);
      if (!this.sessionByKey.has(actual)) this.sessionByKey.set(actual, sid);
    }
  }

  /** For a chat that was archived. Its running turn stays: it goes on, and the chat may come back before it ends. */
  deleteByThread(projectId: string, threadId: string): string[] {
    const prefix = `${projectId}::${threadId}::`;
    const removed: string[] = [];
    for (const [k, sid] of this.sessionByKey.entries()) {
      if (k.startsWith(prefix)) {
        this.sessionByKey.delete(k);
        removed.push(sid);
      }
    }
    return removed;
  }

  setActiveTurn(record: ActiveTurnRecord): void {
    this.activeTurnByThread.set(makeThreadKey(record.projectId, record.threadId), record);
  }

  getActiveTurn(projectId: string, threadId: string): ActiveTurnRecord | undefined {
    return this.activeTurnByThread.get(makeThreadKey(projectId, threadId));
  }

  findActiveTurnBySession(sessionId: string): ActiveTurnRecord | undefined {
    if (!sessionId) return undefined;
    for (const rec of this.activeTurnByThread.values()) {
      if (rec.sessionId === sessionId) return rec;
    }
    return undefined;
  }

  /** Adds the text of an event to its turn, and returns the turn. */
  addText(event: { sessionId: string; turnId: string; text: string; offset?: number }): ActiveTurnRecord | undefined {
    const turn = this.findActiveTurnBySession(event.sessionId);
    if (!turn || turn.turnId !== event.turnId) return undefined;
    turn.live = joinText(turn.live, event.text, event.offset);
    return turn;
  }

  /**
   * Takes the turns that the host says are running in a project, with their text so far. A turn that is not among them and
   * that this window does not wait for has ended.
   */
  takeRunningTurns(projectId: string, turns: readonly RunningTurn[]): void {
    for (const own of this.activeTurnByThread.values()) {
      if (own.projectId === projectId && !own.awaited) own.ended = !turns.some(t => t.turnId === own.turnId);
    }
    for (const { threadId, textStart, text, ...turn } of turns) {
      if (!threadId) continue;
      const own = this.getActiveTurn(projectId, threadId);
      if (own?.turnId === turn.turnId) {
        own.live = joinText(own.live, text, textStart);
      } else if (!own?.awaited) {
        const live = { textStart, text };
        this.setActiveTurn({ ...turn, projectId, threadId, cardId: answerCardId(turn.turnId), live, awaited: false });
      }
    }
  }

  /**
   * Ends the turn of a chat if this window does not wait for it and it is over. `saved` is the chat as the host has it, and
   * `shown` its messages here. Returns the turn that has ended and whether the host has its answer.
   */
  settle(
    projectId: string,
    saved: ResearchThread,
    shown: ResearchThread["items"],
  ): { turnId: string; answered: boolean } | null {
    const turn = this.getActiveTurn(projectId, saved.threadId);
    if (!turn || turn.awaited) return null;
    const { turnId } = turn;
    const answered = hasAnswer(saved.items, turnId);
    const inChat = shown.some(it => it.turnId === turnId);
    // A turn whose message is not here was queued, for example, and this chat never shows it.
    if (inChat && !answered && !turn.ended) return null;
    this.clearActiveTurn(projectId, saved.threadId);
    return inChat || answered ? { turnId, answered } : null;
  }

  clearActiveTurn(projectId: string, threadId: string): void {
    this.activeTurnByThread.delete(makeThreadKey(projectId, threadId));
  }

  snapshotActiveTurns(): Record<string, ActiveTurnRecord> {
    const out: Record<string, ActiveTurnRecord> = {};
    for (const [k, v] of this.activeTurnByThread.entries()) {
      out[k] = v;
    }
    return out;
  }
}
