/** How much text of a running turn the host keeps, in UTF-16 units. */
export const TURN_TEXT_LIMIT = 256 * 1024;

/**
 * The text of a running turn, for a client that subscribes while it runs. It is kept in memory until the turn ends, and
 * it is not in the journal. Of a longer text only the end stays, and `textStart` says how much is missing before it.
 */
export class TurnText {
  private kept = "";
  private length = 0;

  /** Adds the next text, and returns its offset in the turn. */
  push(text: string): number {
    const offset = this.length;
    this.length += text.length;
    this.kept += text;
    // Not at every push: each cut copies all of it.
    if (this.kept.length > 2 * TURN_TEXT_LIMIT) this.kept = this.kept.slice(-TURN_TEXT_LIMIT);
    return offset;
  }

  read(): { textStart: number; text: string } {
    const text = this.kept.slice(-TURN_TEXT_LIMIT);
    return { textStart: this.length - text.length, text };
  }
}
