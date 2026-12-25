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
