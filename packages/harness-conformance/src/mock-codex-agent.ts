import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { keepMemory, readMemory } from "./mock-memory.ts";
import { field, parseWireLine } from "./mock-wire.ts";

// Deterministic mock Codex app-server for conformance tests across all platforms.
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.173.0-mock");
  process.exit(0);
}

let nextReqId = 2000;
let activeTimer: NodeJS.Timeout | null = null;
/** The turn of `[STUBBORN_SLOW]` runs: Codex does not even answer that it should stop. */
let stubborn = false;
/** The thread, if Codex keeps it. */
let keptThread: string | null = null;
let rememberedTag: string | null = null;
let pendingApproval = new Map<number, (result: unknown) => void>();

function send(msg: Record<string, unknown>) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
}

/** What `[PERMISSIONS]` asks for, if no other profile follows it in the prompt. */
const PERMISSIONS = {
  network: null,
  fileSystem: { read: null, write: ["/data/readings"], entries: [entry("/data/readings", "write")] },
};
function entry(path: string, access: string) {
  return { path: { type: "path", path }, access };
}

/**
 * What the real Codex makes of an answer to `item/permissions/requestApproval` (openai/codex f8cc658d,
 * `request_permissions_response_from_client_result`): without `permissions`, or with an unknown scope, nothing is
 * granted, and no scope means "turn". The real one also cuts a grant down to the request; here a different one is told.
 */
function permissionsReply(asked: unknown, result: unknown): string {
  const granted = field(result, "permissions");
  const scope = field(result, "scope") === undefined ? "turn" : field(result, "scope");
  if (typeof granted !== "object" || granted === null || (scope !== "turn" && scope !== "session")) {
    return "UNREADABLE_ANSWER";
  }
  if (!Object.keys(granted).length) return "DENIED_BY_CLIENT";
  const wanted = Object.entries(asked as object).filter(([, value]) => value !== null);
  return (isDeepStrictEqual(granted, Object.fromEntries(wanted)) ? "APPROVED:" : "OTHER_GRANT:") + scope;
}

createInterface({ input: process.stdin }).on("line", line => {
  const msg = parseWireLine(line);
  if (!msg) return;
  if (msg.id != null && !msg.method) {
    const fn = pendingApproval.get(Number(msg.id));
    if (fn) {
      pendingApproval.delete(Number(msg.id));
      fn(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({ id: msg.id, result: { serverInfo: { name: "codex-app-server", version: "0.173.0-mock" } } });
    return;
  }
  if (msg.method === "initialized") return;

  if (msg.method === "thread/start") {
    const validPolicies = new Set(["untrusted", "on-request", "granular", "never"]);
    const ap = field(msg.params, "approvalPolicy");
    if (ap !== undefined && !validPolicies.has(String(ap))) {
      send({
        id: msg.id,
        error: {
          code: -32600,
          message: `Invalid request: unknown variant '${ap}', expected one of 'untrusted', 'on-request', 'granular', 'never'`,
        },
      });
      return;
    }
    keptThread = field(msg.params, "ephemeral") === false ? `thread-kept-${randomUUID()}` : null;
    if (keptThread) keepMemory(keptThread, null);
    send({ id: msg.id, result: { thread: { id: keptThread ?? "thread-mock-1" } } });
    return;
  }

  if (msg.method === "thread/resume") {
    const wanted = String(field(msg.params, "threadId"));
    if (wanted.startsWith("thread-kept-")) {
      const known = readMemory(wanted);
      if (known === undefined) {
        send({ id: msg.id, error: { code: -32600, message: "no rollout found for thread id " + wanted } });
        return;
      }
      keptThread = wanted;
      rememberedTag = known;
    }
    send({
      id: msg.id,
      result: { thread: { id: String(field(msg.params, "threadId") || "thread-resumed-1") }, resumed: true },
    });
    return;
  }

  if (msg.method === "turn/interrupt") {
    if (stubborn) return;
    if (activeTimer) {
      clearInterval(activeTimer);
      activeTimer = null;
    }
    send({ id: msg.id, result: { ok: true } });
    send({ method: "turn/completed", params: { turn: { id: field(msg.params, "turnId"), status: "interrupted" } } });
    return;
  }

  if (msg.method === "turn/start") {
    const turnId = "codex-turn-" + ++nextReqId;
    const prompt = String(field(msg.params, "input", 0, "text") || "");
    send({ id: msg.id, result: { turn: { id: turnId } } });
    send({ method: "turn/started", params: { turn: { id: turnId } } });
    stubborn = prompt.includes("[STUBBORN_SLOW]");
    if (stubborn) return;

    if (prompt.includes("[APPROVAL]")) {
      const reqId = ++nextReqId;
      const profile = prompt.split("[PERMISSIONS]")[1]?.trim();
      const permissions: unknown = profile?.startsWith("{") ? JSON.parse(profile) : PERMISSIONS;
      const environmentId = /\[ENVIRONMENT=([^\]]*)\]/.exec(prompt)?.[1] ?? "local";
      send({
        id: reqId,
        ...(prompt.includes("[FILE]")
          ? { method: "item/fileChange/requestApproval", params: { reason: "Correct the readings" } }
          : prompt.includes("[PERMISSIONS]")
            ? {
                method: "item/permissions/requestApproval",
                params: {
                  threadId: "thread-mock-1",
                  turnId,
                  itemId: "item-1",
                  environmentId: null,
                  startedAtMs: 0,
                  cwd: "/data",
                  reason: "Look at the shared readings",
                  permissions,
                },
              }
            : {
                method: "item/commandExecution/requestApproval",
                params: { command: "python check.py", reason: "Run verification script", environmentId },
              }),
      });
      pendingApproval.set(reqId, result => {
        const dec = String(field(result, "decision") || "decline");
        const accepted = dec === "accept" || dec === "acceptForSession" ? "APPROVED:" + dec : "DENIED_BY_CLIENT";
        send({
          method: "item/agentMessage/delta",
          params: { delta: profile === undefined ? accepted : permissionsReply(permissions, result) },
        });
        send({
          method: "turn/completed",
          params: {
            turn: { id: turnId, status: "completed", usage: { input_tokens: 14, output_tokens: 6, total_tokens: 20 } },
          },
        });
      });
      return;
    }

    const answer = (delta: string) => {
      send({ method: "item/agentMessage/delta", params: { delta } });
      send({ method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
    };
    const memSetMatch = prompt.match(/\[MEM_SET:([A-Za-z0-9_-]+)\]/);
    if (memSetMatch) {
      rememberedTag = memSetMatch[1];
      if (keptThread) keepMemory(keptThread, rememberedTag);
      return answer("OK");
    }
    if (prompt.includes("[MEM_GET]")) return answer(rememberedTag ?? "NONE");

    if (prompt.includes("[SLOW]")) {
      let tick = 0;
      activeTimer = setInterval(() => {
        tick++;
        send({ method: "item/agentMessage/delta", params: { delta: `c-${tick} ` } });
        if (tick >= 200) {
          clearInterval(activeTimer!);
          activeTimer = null;
          send({ method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
        }
      }, 40);
      return;
    }

    if (prompt.includes("[ITEMS_AND_DIFF]")) {
      send({
        method: "item/started",
        params: { item: { id: "item-cmd-1", type: "commandExecution", command: "python verify.py" } },
      });
      send({
        method: "item/completed",
        params: { item: { id: "item-cmd-1", type: "commandExecution", status: "completed", aggregatedOutput: "OK\n" } },
      });
      send({
        method: "turn/diff/updated",
        params: { diff: "--- a/model.py\n+++ b/model.py\n@@ -1 +1 @@\n-k = 4\n+k = 9\n", files: ["model.py"] },
      });
      send({ method: "item/agentMessage/delta", params: { delta: "ITEMS_AND_DIFF_OK" } });
      send({
        method: "turn/completed",
        params: {
          turn: { id: turnId, status: "completed", usage: { input_tokens: 11, output_tokens: 5, total_tokens: 16 } },
        },
      });
      return;
    }

    send({ method: "item/agentMessage/delta", params: { delta: "CODEX_CONFORMANCE_" } });
    send({ method: "item/agentMessage/delta", params: { delta: "OK" } });
    send({
      method: "turn/completed",
      params: {
        turn: { id: turnId, status: "completed", usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } },
      },
    });
  }
});
