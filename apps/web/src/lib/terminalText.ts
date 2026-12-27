export function stripAnsi(input: string): string {
  return input
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r/g, "");
}

/**
 * What a terminal on the screen does not have yet, if `last` is what was written last. `anew`: it has to be emptied first,
 * since `last` is not among the chunks any more: after a lost connection the host sends the whole text again.
 */
export function unwrittenChunks<C>(chunks: readonly C[], last: C | null): { anew: boolean; chunks: readonly C[] } {
  const at = last === null ? -1 : chunks.lastIndexOf(last);
  return { anew: last !== null && at < 0, chunks: chunks.slice(at + 1) };
}
