import { ClientRpcError } from "../transport/client.ts";

/**
 * For an error that needs no message, since what is shown stays as it was. Without a connection nothing is logged: every
 * request fails then, the window says so, and the next subscription reads all of it again.
 */
export function logError(what: string, error: unknown): void {
  if (error instanceof ClientRpcError && error.failure.code === "TRANSPORT_ERROR") return;
  console.error(`${what}: ${error instanceof Error ? error.message : String(error)}`);
}
