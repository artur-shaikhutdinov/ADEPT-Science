/**
 * Decides whether a state from the host is newer than the one on the screen (follow-up of #134). The window applies the
 * first answers of its subscriptions together with slower requests, so an event or an answer that came in the meantime
 * is newer than they are. The host counts the revisions of the inbox and of the settings: a lower one is older.
 *
 * Nothing is compared across connections: a host that started again may count its revisions from a lower number. A state
 * that was asked for on an older connection is refused, since the new one brings a first answer of its own.
 */
export class HostStateOrder {
  private current = 0;
  private readonly newest = new Map<"inbox" | "config", number>();

  /** The connection as it is now. Keep it when a request is sent, for when its answer is applied. */
  get connection(): number {
    return this.current;
  }

  connectionLost() {
    this.current++;
    this.newest.clear();
  }

  /** Whether to show this inbox. If so, it is what later ones are compared with. */
  takesInbox(inbox: { revision: number }, connection = this.current): boolean {
    return this.takes("inbox", inbox.revision, connection);
  }

  /** Whether to apply these settings. If so, they are what later ones are compared with. */
  takesConfig(config: { meta: { revision: number } }, connection = this.current): boolean {
    return this.takes("config", config.meta.revision, connection);
  }

  private takes(state: "inbox" | "config", revision: number, connection: number): boolean {
    // A host from before the inbox had a revision sends none. That is never lower, so its lists count as they come.
    if (connection !== this.current || revision < (this.newest.get(state) ?? 0)) return false;
    this.newest.set(state, revision);
    return true;
  }
}

/**
 * Keeps an answer from replacing what came to the screen after it was asked for, for states of the host that have no
 * revision: the list of agents, the keys, the diagnostics, the projects, the chats. The user can change them while an
 * answer is on its way, and the answer may not know that yet.
 *
 * What counts is when an answer was asked for, not when it came. A change of the user is newer than every answer that
 * was asked for before its result came.
 */
export class AnswerOrder {
  private clock = 0;
  /** When the state that is on the screen was asked for, or changed. */
  private readonly newest = new Map<string, number>();

  /** Call this when the request is sent, and keep the number for when its answer is applied. */
  ask(): number {
    return ++this.clock;
  }

  /** The user changed this, and the result is on the screen now. */
  changed(key: string) {
    this.newest.set(key, this.ask());
  }

  /** Whether to show an answer. If so, it is what later ones are compared with. */
  takes(key: string, asked: number): boolean {
    if (asked < (this.newest.get(key) ?? 0)) return false;
    this.newest.set(key, asked);
    return true;
  }

  /**
   * The same for a list whose entries change one by one, each with the key `scope/id`. A newer entry stays as it is
   * shown, or stays away if it is not shown any more. New ones come first.
   */
  merge<T>(scope: string, asked: number, shown: Iterable<[string, T]>, answer: Iterable<[string, T]>): [string, T][] {
    const newer = new Map([...shown].filter(([id]) => !this.takes(`${scope}/${id}`, asked)));
    const known = [...answer].flatMap(([id, value]): [string, T][] => {
      if (this.takes(`${scope}/${id}`, asked)) return [[id, value]];
      const kept = newer.get(id);
      newer.delete(id);
      return kept === undefined ? [] : [[id, kept]];
    });
    return [...newer, ...known];
  }
}
