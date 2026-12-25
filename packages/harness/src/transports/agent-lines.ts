import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { field, textOf } from "../json-field.ts";

/** The requests of a transport that wait for a reply of the agent, by their JSON-RPC ID. */
export type PendingRequests = Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>;

/**
 * Calls `handle` with the message of each line. A line that is no JSON (for example a log line) is skipped. What `handle`
 * throws goes to `failed`: nobody catches it in the event handler of a stream, so it would end the host.
 */
export function readAgentLines(
  stdout: Readable,
  handle: (message: unknown) => void,
  failed: (message: unknown, error: Error) => void,
) {
  createInterface({ input: stdout }).on("line", line => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    try {
      handle(message);
    } catch (err) {
      failed(message, Error(`A message of the agent could not be handled: ${(err as Error).message}`));
    }
  });
}

/** Tells the side that waits for this JSON-RPC message that it could not be handled: the agent, or a request of ours. */
export function settleFailedMessage(
  message: unknown,
  error: Error,
  pending: PendingRequests,
  answer: (packet: { id: unknown; error: unknown }) => void,
) {
  const id = field(message, "id");
  if (id == null) return;
  if (field(message, "method")) {
    // The ID itself may be what cannot be written.
    const known = typeof id === "string" || typeof id === "number" ? id : null;
    answer({ id: known, error: { code: -32603, message: "Client could not handle the request" } });
    return;
  }
  const key = Number(textOf(id));
  pending.get(key)?.fail(error);
  pending.delete(key);
}

/** Whether a field that should be text has another type. A missing one is allowed. */
export function isNotText(value: unknown): boolean {
  return value != null && typeof value !== "string";
}
