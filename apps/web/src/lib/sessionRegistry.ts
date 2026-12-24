import type { PermissionMode } from "../../../../packages/contracts/src/browser.ts";

export type ActiveTurnRecord = {
  projectId: string;
  threadId: string;
  cardId: string;
  sessionId: string;
  startedAt: number;
};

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

  deleteByThread(projectId: string, threadId: string): string[] {
    const prefix = `${projectId}::${threadId}::`;
    const removed: string[] = [];
    for (const [k, sid] of this.sessionByKey.entries()) {
      if (k.startsWith(prefix)) {
        this.sessionByKey.delete(k);
        removed.push(sid);
      }
    }
    this.activeTurnByThread.delete(makeThreadKey(projectId, threadId));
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
