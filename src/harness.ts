export type HarnessName = "codex" | "kimi";
import { field } from "../packages/harness/src/json-field.ts";

/** A JSON-RPC packet of a vendor CLI, as it came: only `jsonrpc` is ours. */
export type Wire = {
  jsonrpc?: string;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};
export function normalize(harness: HarnessName, packet: Wire) {
  const method = packet.method;
  if (harness === "codex") {
    if (method === "item/agentMessage/delta") return "text";
    if (method === "turn/started") return "started";
    if (method === "turn/completed") return "finished";
    if (packet.id != null && typeof method === "string" && method.endsWith("/requestApproval")) return "approval";
  } else {
    if (method === "session/request_permission") return "approval";
    if (method === "session/update" && field(packet.params, "update", "sessionUpdate") === "agent_message_chunk")
      return "text";
  }
  return "other";
}
export function deny(harness: HarnessName, packet: Wire): Wire {
  if (normalize(harness, packet) !== "approval") throw Error("Unsupported approval request");
  return {
    jsonrpc: "2.0",
    id: packet.id,
    result: harness === "kimi" ? { outcome: { outcome: "cancelled" } } : { decision: "decline" },
  };
}
