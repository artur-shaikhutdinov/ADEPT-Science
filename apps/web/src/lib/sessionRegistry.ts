import type { PermissionMode, ResearchThread, RunningTurn } from "../../../../packages/contracts/src/browser.ts";
import { hasAnswer, joinText, type LiveText } from "./runningTurn.ts";

export type ActiveTurnRecord = {
  projectId: string;
  threadId: string;
  cardId: string;
  /** Until `begun` the last one that is known, or empty: the turn may still get another. */
  sessionId: string;
  /** For a turn of this window: the session that gets it, or null if the agent could not be started. */
  begun?: Promise<string | null>;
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
  /** The user clicked Stop while the session was still starting. */
  cancelRequested?: boolean;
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
  worktreeId?: string,
): string {
  return `${projectId}::${threadId}::${profileId}::${modelPin.trim() || "default"}${worktreeId ? "::worktree/" + worktreeId : ""}::${permissionMode}`;
}

/**
 * Pure, browser-safe registry isolating harness sessions and active turns per
 * (projectId, threadId, profileId, modelPin, permissionMode) tuple.
 */
export class ThreadSessionRegistry {
  private readonly sessionByKey = new Map<string, string>();
  private readonly activeTurnByThread = new Map<string, ActiveTurnRecord>();
  /**
   * Turns that the host has started while the one before them has not ended here yet: its answer is still on the way. The
   * first one of a chat is next when that one is cleared.
   */
  private nextTurns: ActiveTurnRecord[] = [];
  /** The plans that this window is approving or running, so that a second click does nothing. */
  readonly runningPlans = new Set<string>();
  /** Sessions that this window has started and whose agent knows nothing of the chat. The first message says so. */
  readonly unaware = new Set<string>();

  getSession(key: string): string | undefined {
    return this.sessionByKey.get(key);
  }

  setSession(key: string, sessionId: string): void {
    this.sessionByKey.set(key, sessionId);
  }

  deleteSession(key: string): boolean {
    return this.sessionByKey.delete(key);
  }

  /** The host has ended, and its sessions with it. The next message of a chat takes them up in the next host. */
  hostEnded(): void {
    this.sessionByKey.clear();
    this.unaware.clear();
  }

  hasSessions(projectId: string, threadId: string): boolean {
    const prefix = `${projectId}::${threadId}::`;
    return [...this.sessionByKey.keys()].some(k => k.startsWith(prefix));
  }

  /**
   * The host may have lowered a session since it was filed here. File each session of the thread under the mode that the
   * host reports. A session that is already filed under that mode keeps its place. One that is not live any more, for
   * example because its agent has ended, is forgotten: the next message starts another.
   */
  refileThread(
    projectId: string,
    threadId: string,
    sessions: ReadonlyArray<{ sessionId: string; permissionMode: PermissionMode; live?: boolean }>,
  ): void {
    const prefix = `${projectId}::${threadId}::`;
    const known = new Map(sessions.map(s => [s.sessionId, s]));
    for (const [key, sid] of [...this.sessionByKey]) {
      const session = known.get(sid);
      if (!session || !key.startsWith(prefix)) continue;
      if (session.live === false) {
        this.sessionByKey.delete(key);
        continue;
      }
      const actual = key.slice(0, key.lastIndexOf("::") + 2) + session.permissionMode;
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

  /** A turn that runs, or that is over but has not ended here yet. */
  findTurn(sessionId: string, turnId: string): ActiveTurnRecord | undefined {
    return [...this.activeTurnByThread.values(), ...this.nextTurns].find(
      t => t.turnId === turnId && t.sessionId === sessionId,
    );
  }

  /**
   * Takes a turn that the host has just started and that this window did not send: from the queue, or for another window.
   * Returns nothing for one that it knows.
   */
  startTurn(projectId: string, turn: Omit<RunningTurn, "textStart" | "text">): ActiveTurnRecord | undefined {
    const { threadId } = turn;
    if (!threadId || this.getActiveTurn(projectId, threadId)?.turnId === turn.turnId) return undefined;
    if (this.findTurn(turn.sessionId, turn.turnId)) return undefined;
    const live = { textStart: 0, text: "" };
    const record = { ...turn, projectId, threadId, cardId: answerCardId(turn.turnId), live, awaited: false };
    if (this.getActiveTurn(projectId, threadId)) this.nextTurns.push(record);
    else this.setActiveTurn(record);
    return record;
  }

  /** Adds the text of an event to its turn, and returns the turn. */
  addText(event: { sessionId: string; turnId: string; text: string; offset?: number }): ActiveTurnRecord | undefined {
    const turn = this.findTurn(event.sessionId, event.turnId);
    if (!turn) return undefined;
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
    // Those that have ended come with the chat.
    this.nextTurns = this.nextTurns.filter(t => t.projectId !== projectId);
    for (const { textStart, text, ...turn } of turns) {
      if (!turn.threadId) continue;
      const own = this.getActiveTurn(projectId, turn.threadId);
      if (own && own.turnId !== turn.turnId && !own.awaited) this.clearActiveTurn(projectId, turn.threadId);
      const taken = this.startTurn(projectId, turn) ?? own;
      if (taken?.turnId === turn.turnId) taken.live = joinText(taken.live, text, textStart);
    }
  }

  /**
   * Ends the turn of a chat if this window does not wait for it and it is over. `saved` is the chat as the host has it, and
   * `shown` its messages here. Returns the turn that has ended and whether the host has its answer. Turns after it that are
   * over, too, are not next any more.
   */
  settle(
    projectId: string,
    saved: ResearchThread,
    shown: ResearchThread["items"],
  ): { turnId: string; answered: boolean } | null {
    this.nextTurns = this.nextTurns.filter(
      t =>
        t.projectId !== projectId || t.threadId !== saved.threadId || (!t.ended && !hasAnswer(saved.items, t.turnId)),
    );
    const turn = this.getActiveTurn(projectId, saved.threadId);
    if (!turn || turn.awaited) return null;
    const { turnId } = turn;
    const answered = hasAnswer(saved.items, turnId);
    const inChat = shown.some(it => it.turnId === turnId);
    // A turn whose message is not here was sent by another client, for example, and this chat never shows it.
    if (inChat && !answered && !turn.ended) return null;
    this.clearActiveTurn(projectId, saved.threadId);
    return inChat || answered ? { turnId, answered } : null;
  }

  clearActiveTurn(projectId: string, threadId: string): void {
    this.activeTurnByThread.delete(makeThreadKey(projectId, threadId));
    const next = this.nextTurns.find(t => t.projectId === projectId && t.threadId === threadId);
    if (!next) return;
    this.nextTurns = this.nextTurns.filter(t => t !== next);
    this.setActiveTurn(next);
  }

  snapshotActiveTurns(): Record<string, ActiveTurnRecord> {
    const out: Record<string, ActiveTurnRecord> = {};
    for (const [k, v] of this.activeTurnByThread.entries()) {
      out[k] = v;
    }
    return out;
  }
}
