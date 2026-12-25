/**
 * Decides whether a state from the host is newer than the one on the screen (follow-up of #134). The window applies the
 * first answers of its subscriptions together with slower requests, so an event or an answer that came in the meantime
 * is newer than they are.
 *
 * Nothing is compared across connections: a host that started again may count its revisions from a lower number. A state
 * that was asked for on an older connection is refused, since the new one brings a first answer of its own.
 */
export class HostStateOrder {
  private current = 0;
  private inboxSeen = false;
  private revision: number | null = null;

  /** The connection as it is now. Keep it when a request is sent, for when its answer is applied. */
  get connection(): number {
    return this.current;
  }

  connectionLost() {
    this.current++;
    this.inboxSeen = false;
    this.revision = null;
  }

  /** An inbox list came that is newer than the first answer: a live event, or a list that was asked for later. */
  inboxCame() {
    this.inboxSeen = true;
  }

  /** Whether to show the inbox from the answer of the subscription. The inbox has no revision to compare. */
  takesFirstInbox(connection: number): boolean {
    return connection === this.current && !this.inboxSeen;
  }

  /** Whether to apply these settings. If so, they are what later ones are compared with. */
  takesConfig(config: { meta: { revision: number } }, connection = this.current): boolean {
    const { revision } = config.meta;
    if (connection !== this.current || (this.revision !== null && revision < this.revision)) return false;
    this.revision = revision;
    return true;
  }
}
