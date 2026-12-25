import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { spawnSync, type ChildProcess } from "node:child_process";
import {
  ServiceError,
  toolKindOf,
  type ApprovalDecision,
  type PermissionMode,
  type TokenUsage,
  type ToolKind,
} from "../../../contracts/src/index.ts";
import {
  canonicalModelMatches,
  spawnHarnessProcess,
  type HarnessTransportHandle,
  type TransportStartOptions,
  type TransportStartResult,
  type TurnRunOptions,
  type TurnRunResult,
} from "./types.ts";
import { isNotText, readAgentLines, settleFailedMessage, type PendingRequests } from "./agent-lines.ts";
import { arrayOrNull, field, isRecord, textOf } from "../json-field.ts";

// What this transport reads from an ACP agent. The agent is a vendor CLI whose output changes between versions, so
// nothing is validated up front: each value stays `unknown` and is read with `field()` and a typeof check, and a
// missing or differently typed field falls back as it always has.
//
// - A line: a JSON-RPC message `{ id?, method?, params?, result?, error?: { code?, message? } }`.
// - `session/new` and `session/set_config_option` results: the active model is `models.currentModelId`, `model`,
//   or the `currentValue` (else `value`) of the `configOptions` entry whose `category` or `id` is "model".
// - `session/update` params: `{ update: { sessionUpdate, content?: { text }, toolCallId?, title?, name?, rawInput?,
//   status?, rawOutput?, usage? } }`; token counts are `inputTokens`, `outputTokens`, `totalTokens`.
// - `session/request_permission` params: `{ toolCall?: { toolCallId?, title?, kind? },
//   options?: [{ kind?, optionId? }] }`.
// - `session/prompt` result: `{ stopReason?, usage? }`.

/** The fields of one JSON-RPC line from the agent. */
type AcpLine = { id: unknown; method: unknown; params: unknown; result: unknown; error: unknown };

/** The last kind and title of a tool call. The title is as the agent wrote it, of any type. */
type ToolCallFacts = { kind: ToolKind | undefined; title: unknown };

/** A line this transport writes; `id` echoes the agent's own id when it answers an agent request. */
type AcpOutgoing = { id?: unknown; method?: string; params?: unknown; result?: unknown; error?: unknown };

function extractAcpModelId(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const current = field(payload, "models", "currentModelId");
  if (typeof current === "string" && current.trim()) return current.trim();
  if (typeof payload.model === "string" && payload.model.trim()) return payload.model.trim();
  const configOptions = arrayOrNull(payload.configOptions);
  if (configOptions) {
    const opt = configOptions.find(o => field(o, "category") === "model" || field(o, "id") === "model");
    const val = field(opt, "currentValue") ?? field(opt, "value");
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

/** Token counts from an ACP usage object; a count that is not a number is left out. */
function acpUsage(u: unknown): TokenUsage {
  const count = (key: string) => {
    const v = field(u, key);
    return typeof v === "number" ? v : undefined;
  };
  return { inputTokens: count("inputTokens"), outputTokens: count("outputTokens"), totalTokens: count("totalTokens") };
}

function mapAcpPermissionOutcome(decision: ApprovalDecision, options: unknown) {
  if (decision === "deny" || decision === "revoked") {
    return { outcome: { outcome: "cancelled" } };
  }
  const preferredKinds = decision === "allow-session" ? ["allow_always", "allow_once"] : ["allow_once", "allow_always"];
  const optionId = (o: unknown) => {
    const id = field(o, "optionId");
    return typeof id === "string" ? id : undefined;
  };
  const list = arrayOrNull(options);
  if (list && list.length > 0) {
    for (const kind of preferredKinds) {
      const match = list.find(o => field(o, "kind") === kind && optionId(o) !== undefined);
      if (match) return { outcome: { outcome: "selected", optionId: optionId(match) } };
    }
    const first = list.find(o => optionId(o) !== undefined);
    if (first) return { outcome: { outcome: "selected", optionId: optionId(first) } };
  }
  return { outcome: { outcome: "selected", optionId: decision === "allow-session" ? "allow_always" : "allow_once" } };
}

export class AcpTransport implements HarnessTransportHandle {
  private readonly executable: string;
  private readonly args: string[];
  private readonly env: NodeJS.ProcessEnv;
  private child: ChildProcess | null = null;
  private remoteSessionId = "";
  private nextId = 0;
  private pending: PendingRequests = new Map();
  private activeTurn: TurnRunOptions | null = null;
  private activeText = "";
  private activeUsage: TokenUsage | undefined;
  /** By tool call ID: a permission request repeats only the fields that changed. */
  private readonly toolCalls = new Map<string, ToolCallFacts>();
  private onWireSink: ((dir: "in" | "out", packet: unknown) => void) | null = null;
  private cancelledTurn = false;
  /** Why a message of this turn could not be handled. Something is missing then, so the turn ends as failed. */
  private messageError = "";

  constructor(executable: string, args: string[], env: NodeJS.ProcessEnv) {
    this.executable = executable;
    this.args = args;
    this.env = env;
  }

  private send(packet: AcpOutgoing) {
    const full = { jsonrpc: "2.0", ...packet };
    this.onWireSink?.("out", full);
    this.child?.stdin?.write(JSON.stringify(full) + "\n");
  }

  /** Sends a refusal, which the agent must get even if the wire log cannot be written. */
  private refuse(packet: AcpOutgoing) {
    try {
      this.send(packet);
    } catch (err) {
      this.noteMessageError(err as Error);
      this.child?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
    }
  }

  private noteMessageError(error: Error) {
    if (this.activeTurn) this.messageError ||= error.message;
    else console.error("ACP: " + error.message);
  }

  /**
   * What the agent says about a tool call: in this message or, where it says nothing there, in earlier ones of the turn.
   * An unknown kind leaves none. A blank title says nothing, so it cannot hide an earlier one.
   */
  private noteToolCall(toolCall: unknown): ToolCallFacts {
    const id = field(toolCall, "toolCallId");
    const kind = field(toolCall, "kind");
    const title = field(toolCall, "title");
    const known = typeof id === "string" ? this.toolCalls.get(id) : undefined;
    const facts: ToolCallFacts = {
      kind: kind == null ? known?.kind : toolKindOf(kind),
      title: title == null || (typeof title === "string" && !title.trim()) ? known?.title : title,
    };
    if (typeof id === "string") this.toolCalls.set(id, facts);
    return facts;
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const id = ++this.nextId;
    return new Promise<unknown>((ok, fail) => {
      this.pending.set(id, { ok, fail });
      this.send({ id, method, params });
    });
  }

  async start(
    cwd: string,
    model: string | null,
    _permissionMode: PermissionMode,
    options?: TransportStartOptions,
  ): Promise<TransportStartResult> {
    this.onWireSink = options?.onWire ?? null;
    const child = spawnHarnessProcess(this.executable, this.args, cwd, this.env);
    this.child = child;
    const abortAll = (err: Error) => {
      for (const p of this.pending.values()) p.fail(err);
      this.pending.clear();
    };
    child.on("error", abortAll);
    child.on("close", () => abortAll(Error("ACP agent transport closed")));
    child.stdin?.on("error", abortAll);
    child.stderr?.resume();

    const handle = (raw: unknown) => {
      this.onWireSink?.("in", raw);
      // JSON that is not an object (null, a number, a string, an array) is not a JSON-RPC message: ignore it.
      if (!isRecord(raw)) return;
      const pkt: AcpLine = { id: raw.id, method: raw.method, params: raw.params, result: raw.result, error: raw.error };
      if (pkt.id != null && !pkt.method) {
        const entry = this.pending.get(Number(textOf(pkt.id)));
        if (entry) {
          this.pending.delete(Number(textOf(pkt.id)));
          if (pkt.error) {
            const code = textOf(field(pkt.error, "code"));
            entry.fail(Error(`ACP RPC ${code}: ${textOf(field(pkt.error, "message") || "").slice(0, 400)}`));
          } else {
            entry.ok(pkt.result);
          }
        }
        return;
      }
      if (!pkt.method) return;
      this.handleNotificationOrRequest(pkt);
    };
    readAgentLines(child.stdout!, handle, (message, error) => {
      this.noteMessageError(error);
      settleFailedMessage(message, error, this.pending, packet => this.refuse(packet));
    });

    await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "adept-science", version: "0.0.1" },
    });

    const mcpServers = (options?.mcpServers ?? []).map(s => ({
      name: s.name,
      command: s.command,
      args: s.args,
      env: Object.entries(s.env ?? {}).map(([name, value]) => ({ name, value })),
    }));
    const session = await this.request("session/new", { cwd, mcpServers });
    this.remoteSessionId = textOf(field(session, "sessionId") || randomUUID());
    const initialReported = extractAcpModelId(session);
    let resolvedModel: string | null = initialReported;
    let modelSelectionVerified = Boolean(!model && initialReported);
    let modelVerificationReason: string | undefined;

    if (model) {
      let setRes: unknown;
      try {
        setRes = await this.request("session/set_config_option", {
          sessionId: this.remoteSessionId,
          configId: "model",
          value: model,
        });
      } catch (err) {
        if (options?.strictModelPin) {
          throw new ServiceError(
            "MODEL_SELECTION_REJECTED",
            `Harness rejected manual model '${model}': ${(err as Error).message}`,
            { requestedModel: model, error: (err as Error).message },
          );
        }
        modelSelectionVerified = false;
        modelVerificationReason = `session/set_config_option failed: ${(err as Error).message}`;
        return {
          remoteSessionId: this.remoteSessionId,
          requestedModel: model,
          resolvedModel,
          modelSelectionVerified,
          modelVerificationReason,
          discoveredModels: session,
        };
      }

      const confirmed = extractAcpModelId(setRes);
      if (confirmed) {
        resolvedModel = confirmed;
        if (canonicalModelMatches(model, confirmed)) {
          modelSelectionVerified = true;
        } else {
          modelSelectionVerified = false;
          modelVerificationReason = `Harness confirmed model '${confirmed}' instead of requested '${model}'`;
          if (options?.strictModelPin) {
            throw new ServiceError("MODEL_SELECTION_MISMATCH", modelVerificationReason, {
              requestedModel: model,
              resolvedModel: confirmed,
            });
          }
        }
      } else {
        // Never treat requestedModel as proof of resolvedModel when agent does not echo confirmation
        resolvedModel = initialReported && canonicalModelMatches(model, initialReported) ? initialReported : null;
        modelSelectionVerified = Boolean(resolvedModel);
        if (!modelSelectionVerified) {
          modelVerificationReason = "ACP agent accepted session/set_config_option without confirming active model ID";
        }
      }
    }

    return {
      remoteSessionId: this.remoteSessionId,
      requestedModel: model,
      resolvedModel,
      modelSelectionVerified,
      ...(modelVerificationReason ? { modelVerificationReason } : {}),
      discoveredModels: session,
    };
  }

  private handleNotificationOrRequest(pkt: AcpLine) {
    const turn = this.activeTurn;
    if (pkt.method === "session/update" && turn) {
      const upd = field(pkt.params, "update");
      if (!upd) return;
      const kind = field(upd, "sessionUpdate");
      const text = field(upd, "content", "text");
      if (kind === "agent_message_chunk" && typeof text === "string") {
        this.activeText += text;
        turn.onEvent({
          type: "text.delta",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          text,
        });
      } else if (kind === "tool_call") {
        this.noteToolCall(upd);
        turn.onEvent({
          type: "tool.call",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          toolCallId: textOf(field(upd, "toolCallId") || randomUUID()),
          name: textOf(field(upd, "title") || field(upd, "name") || "tool"),
          input: field(upd, "rawInput"),
        });
      } else if (kind === "tool_call_update") {
        this.noteToolCall(upd);
        turn.onEvent({
          type: "tool.result",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          toolCallId: textOf(field(upd, "toolCallId") || ""),
          status: textOf(field(upd, "status") || "updated"),
          output: field(upd, "rawOutput"),
        });
      } else if (kind === "usage" || field(upd, "usage")) {
        this.activeUsage = acpUsage(field(upd, "usage") ?? upd);
        turn.onEvent({
          type: "usage.reported",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          usage: this.activeUsage,
        });
      }
      return;
    }

    if (pkt.method === "session/request_permission" && pkt.id != null) {
      if (!turn) {
        this.send({ id: pkt.id, result: { outcome: { outcome: "cancelled" } } });
        return;
      }
      const approvalId = randomUUID();
      const toolCall = field(pkt.params, "toolCall");
      const options = field(pkt.params, "options");
      const { kind, title } = this.noteToolCall(toolCall);
      const malformed =
        !isRecord(toolCall) ||
        !arrayOrNull(options) ||
        [toolCall.toolCallId, toolCall.kind, toolCall.title, title].some(isNotText);
      const toolName = textOf(title || field(toolCall, "kind") || "permission");
      // The Plan Gate cannot judge such a request. Without a kind it holds it.
      const toolKind = malformed ? undefined : kind;
      const summary = textOf(title || "Agent requested tool permission");
      turn
        .requestApproval({
          approvalId,
          toolName,
          ...(toolKind ? { toolKind } : {}),
          summary,
          ...(malformed ? { malformed } : {}),
          raw: pkt.params,
        })
        .then(decision => {
          this.send({ id: pkt.id, result: mapAcpPermissionOutcome(decision, options) });
        })
        .catch(() => {
          this.refuse({ id: pkt.id, result: { outcome: { outcome: "cancelled" } } });
        });
      return;
    }

    if (pkt.id != null) {
      this.send({
        id: pkt.id,
        error: { code: -32601, message: "Client does not support method " + textOf(pkt.method) },
      });
    }
  }

  async runTurn(opts: TurnRunOptions): Promise<TurnRunResult> {
    this.activeTurn = opts;
    this.onWireSink = opts.onWire;
    this.activeText = "";
    this.activeUsage = undefined;
    this.toolCalls.clear();
    this.cancelledTurn = false;
    this.messageError = "";
    opts.onEvent({ type: "turn.started", sessionId: opts.sessionId, turnId: opts.turnId });
    try {
      const res = await this.request("session/prompt", {
        sessionId: this.remoteSessionId,
        prompt: [{ type: "text", text: opts.prompt }],
      });
      const stopReason = textOf(field(res, "stopReason") || "end_turn");
      const usage = field(res, "usage");
      if (usage && !this.activeUsage) this.activeUsage = acpUsage(usage);
      const cancelled = this.cancelledTurn || ["cancelled", "canceled", "interrupted"].includes(stopReason);
      const error = cancelled ? "" : this.messageError;
      const outcome = cancelled ? "cancelled" : error ? "failed" : "completed";
      opts.onEvent({
        type: "turn.completed",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        outcome,
        text: this.activeText,
        ...(error ? { error } : {}),
      });
      return {
        outcome,
        text: this.activeText,
        ...(this.activeUsage ? { usage: this.activeUsage } : {}),
        ...(error ? { error } : {}),
      };
    } catch (err) {
      const outcome = this.cancelledTurn ? "cancelled" : "failed";
      const message = (err as Error).message;
      opts.onEvent({
        type: "turn.completed",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        outcome,
        text: this.activeText,
        ...(outcome === "failed" ? { error: message } : {}),
      });
      return {
        outcome,
        text: this.activeText,
        ...(this.activeUsage ? { usage: this.activeUsage } : {}),
        ...(outcome === "failed" ? { error: message } : {}),
      };
    } finally {
      this.activeTurn = null;
    }
  }

  async cancelTurn(_turnId: string): Promise<void> {
    this.cancelledTurn = true;
    try {
      this.send({ method: "session/cancel", params: { sessionId: this.remoteSessionId } });
    } catch {
      // The agent may already be gone; cancelTurn's caller only needs a best-effort cancel.
    }
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      // The stdin pipe may already be closed; the process is stopped below.
    }
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close");
      if (process.platform === "win32" && child.pid) {
        try {
          spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
            stdio: "ignore",
            timeout: 2000,
            windowsHide: true,
          });
        } catch {
          // The process may already have exited.
        }
      }
      child.kill();
      await Promise.race([closed, new Promise(r => setTimeout(r, 1500))]).catch(() => {});
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
  }
}
