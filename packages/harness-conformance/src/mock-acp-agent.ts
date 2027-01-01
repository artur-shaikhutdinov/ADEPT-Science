import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { keepMemory, readMemory } from "./mock-memory.ts";
import { field, parseWireLine } from "./mock-wire.ts";

// Deterministic mock ACP v1 agent for conformance tests across all platforms.
if (process.argv.includes("--version")) {
  console.log("mock-acp-agent 1.0.0");
  process.exit(0);
}

let nextReqId = 1000;
let activeTimer: NodeJS.Timeout | null = null;
let activePromptRpcId: number | string | null = null;
let stubbornNoCancel = false;
let receivedMcpServers: unknown[] = [];
let rememberedTag: string | null = null;
let processSessionId = `acp-sess-${randomUUID().slice(0, 8)}`;
/** Without it the agent does not say that it can load a session. */
const canLoad = !process.argv.includes("--no-load");
let pendingPerm = new Map<number, (result: unknown) => void>();

function send(msg: Record<string, unknown>) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
}

function sendChunk(sessionId: string, text: string) {
  send({
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  });
}

createInterface({ input: process.stdin }).on("line", line => {
  const msg = parseWireLine(line);
  if (!msg) return;
  if (msg.id != null && !msg.method) {
    const fn = pendingPerm.get(Number(msg.id));
    if (fn) {
      pendingPerm.delete(Number(msg.id));
      fn(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-acp-agent", version: "1.0.0" },
        ...(canLoad ? { agentCapabilities: { loadSession: true } } : {}),
      },
    });
    return;
  }

  if (msg.method === "session/load") {
    if (process.argv.includes("--broken-load")) process.exit(3);
    const wanted = String(field(msg.params, "sessionId"));
    const known = readMemory(wanted);
    if (known === undefined || !canLoad) {
      send({ id: msg.id, error: { code: -32002, message: "Resource not found: " + wanted } });
      return;
    }
    const servers = field(msg.params, "mcpServers");
    receivedMcpServers = Array.isArray(servers) ? servers : [];
    processSessionId = wanted;
    rememberedTag = known;
    sendChunk(wanted, "[an earlier answer]");
    send({ id: msg.id, result: null });
    return;
  }

  if (msg.method === "session/new") {
    const servers = field(msg.params, "mcpServers");
    receivedMcpServers = Array.isArray(servers) ? servers : [];
    send({ id: msg.id, result: { sessionId: processSessionId } });
    return;
  }

  if (msg.method === "session/set_config_option") {
    const val = String(field(msg.params, "value") || "");
    if (val === "reject-me") {
      send({ id: msg.id, error: { code: -32001, message: "Model 'reject-me' is not supported by agent" } });
      return;
    }
    if (val === "mismatch-me") {
      send({
        id: msg.id,
        result: {
          configOptions: [{ id: "model", category: "model", currentValue: "other-model-v1" }],
        },
      });
      return;
    }
    if (val === "unconfirmed-me") {
      send({ id: msg.id, result: { ok: true } });
      return;
    }
    send({
      id: msg.id,
      result: {
        ok: true,
        configOptions: [{ id: "model", category: "model", currentValue: val || "mock-default" }],
      },
    });
    return;
  }

  if (msg.method === "session/cancel") {
    if (stubbornNoCancel) return;
    if (activeTimer) {
      clearInterval(activeTimer);
      activeTimer = null;
    }
    if (activePromptRpcId != null) {
      const id = activePromptRpcId;
      activePromptRpcId = null;
      send({ id, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const sessionId = String(field(msg.params, "sessionId") || "acp-sess-1");
    const prompt = String(field(msg.params, "prompt", 0, "text") || "");
    activePromptRpcId = typeof msg.id === "number" || typeof msg.id === "string" ? msg.id : null;
    stubbornNoCancel = prompt.includes("[STUBBORN_SLOW]");

    if (prompt.includes("[CHECK_CWD]")) {
      sendChunk(sessionId, process.cwd());
      activePromptRpcId = null;
      send({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (prompt.includes("[CHECK_MCP]")) {
      const names = receivedMcpServers.map(s => field(s, "name") || "").join(",");
      sendChunk(sessionId, `MCP_COUNT=${receivedMcpServers.length}:${names}`);
      activePromptRpcId = null;
      send({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    const memSetMatch = prompt.match(/\[MEM_SET:([A-Za-z0-9_-]+)\]/);
    if (memSetMatch) {
      rememberedTag = memSetMatch[1];
      keepMemory(processSessionId, rememberedTag);
      sendChunk(sessionId, "OK");
      activePromptRpcId = null;
      send({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (prompt.includes("[MEM_GET]")) {
      sendChunk(sessionId, rememberedTag ?? "NONE");
      activePromptRpcId = null;
      send({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (prompt.includes("[PLAN_GATE:")) {
      sendChunk(
        sessionId,
        "# Oscillator Verification Plan\n1. Verify symbolic period in SymPy\n2. Check SI units with Pint\n",
      );
      activePromptRpcId = null;
      send({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (prompt.includes("[STUBBORN_SLOW]")) {
      activeTimer = setInterval(() => {
        sendChunk(sessionId, ".");
      }, 200);
      return;
    }

    if (prompt.includes("[APPROVAL]")) {
      const reqId = ++nextReqId;
      const title = prompt.split("[TITLE]")[1] ?? "Write verification artifact";
      const kind = /\[KIND=(\w*)\]/.exec(prompt)?.[1] ?? "edit";
      const known = { toolCallId: "tc-1", title, ...(kind ? { kind } : {}) };
      // An agent may announce the tool call first and then repeat only what changed.
      const announced = /\[ANNOUNCED=([^\]]*)\]/.exec(prompt)?.[1];
      if (announced) {
        const update = { ...known, sessionUpdate: "tool_call", title: announced };
        send({ method: "session/update", params: { sessionId, update } });
      }
      const options = [
        { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
        { optionId: "allow_always", kind: "allow_always", name: "Always allow" },
        { optionId: "reject_once", kind: "reject_once", name: "Deny" },
      ];
      send({
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: announced ? { toolCallId: known.toolCallId } : known,
          options: prompt.includes("[NO_ONCE]") ? options.slice(1) : options,
        },
      });
      pendingPerm.set(reqId, result => {
        const outcome = field(result, "outcome", "outcome");
        const opt = field(result, "outcome", "optionId");
        if (outcome === "selected" && (opt === "allow_once" || opt === "allow_always")) {
          sendChunk(sessionId, "APPROVED:" + opt);
        } else {
          sendChunk(sessionId, "DENIED_BY_CLIENT");
        }
        activePromptRpcId = null;
        send({
          id: msg.id,
          result: { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 } },
        });
      });
      return;
    }

    if (prompt.includes("[SLOW]")) {
      let tick = 0;
      activeTimer = setInterval(() => {
        tick++;
        sendChunk(sessionId, `tick-${tick} `);
        if (tick >= 200) {
          clearInterval(activeTimer!);
          activeTimer = null;
          if (activePromptRpcId != null) {
            const id = activePromptRpcId;
            activePromptRpcId = null;
            send({ id, result: { stopReason: "end_turn" } });
          }
        }
      }, 40);
      return;
    }

    if (prompt.includes("[DERIVE_MATH]")) {
      sendChunk(
        sessionId,
        "For a damped harmonic oscillator with damping rate $\\gamma$ and natural frequency $\\omega_0$, the quasi-period is:\n\n$$T_d = \\frac{2\\pi}{\\sqrt{\\omega_0^2 - \\gamma^2}}$$\n\nLinked attempt: <run:R2/>",
      );
      activePromptRpcId = null;
      send({
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 14, outputTokens: 28, totalTokens: 42 } },
      });
      return;
    }

    if (prompt.includes("[ADEPT_BLIND_REVIEW]")) {
      if (prompt.includes("[FORCE_INVALID_REVIEW]")) {
        sendChunk(sessionId, "This is not valid JSON and does not follow the schema.");
      } else if (prompt.includes("[FORCE_REJECT_REVIEW]")) {
        sendChunk(
          sessionId,
          JSON.stringify({
            verdict: "reject",
            summary: "Independent blind audit rejected the result due to missing convergence margin.",
            objections: [
              {
                objectionId: "obj-blind-1",
                severity: "blocking",
                category: "numerical",
                summary: "Verify ODE tolerance margin against refined step size",
              },
            ],
          }),
        );
      } else {
        sendChunk(
          sessionId,
          JSON.stringify({
            verdict: "approve",
            summary: "Independent blind audit verified frozen evidence packet and checks.",
            objections: [],
          }),
        );
      }
      activePromptRpcId = null;
      send({
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 40, outputTokens: 32, totalTokens: 72 } },
      });
      return;
    }

    // Echo with a simulated secret field in wire metadata to verify scrubbing.
    send({
      method: "session/update",
      params: {
        sessionId,
        apiKey: "sk-mocksecret1234567890",
        update: { sessionUpdate: "tool_call", toolCallId: "tc-echo", title: "cas_verify", rawInput: { expr: "pi" } },
      },
    });
    sendChunk(sessionId, "ADEPT_CONFORMANCE_");
    sendChunk(sessionId, "OK");
    activePromptRpcId = null;
    send({
      id: msg.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
    });
  }
});
