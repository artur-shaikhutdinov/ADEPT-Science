/**
 * One line in the log of the host, for an error that no client gets. `code` is a fixed word to search for. Neither `what` nor
 * the error may have a secret or the contents of a file. `ensureHost` sends this output to `host.log`.
 */
export function logFailure(code: string, what: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`${new Date().toISOString()} ${code} ${what}: ${message}`.replace(/\s+/g, " "));
}
