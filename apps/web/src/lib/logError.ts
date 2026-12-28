import { ClientRpcError } from "../transport/client.ts";

/** The connection is lost: every request fails, the window says so, and the next connection reads all of it again. */
export const isConnectionLost = (error: unknown): boolean =>
  error instanceof ClientRpcError && error.failure.code === "TRANSPORT_ERROR";

/**
 * For an error that needs no message, since what is shown stays as it was. Without a connection nothing is logged.
 */
export function logError(what: string, error: unknown): void {
  if (isConnectionLost(error)) return;
  console.error(`${what}: ${error instanceof Error ? error.message : String(error)}`);
}
