import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { spawnSync, type ChildProcess } from "node:child_process";
import {
  ServiceError,
  type ApprovalDecision,
  type PermissionMode,
  type TokenUsage,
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

function extractAcpModelId(payload: any): string | null {
  if (!payload || typeof payload !== "object") return null;
  if (typeof payload.models?.currentModelId === "string" && payload.models.currentModelId.trim()) {
    return payload.models.currentModelId.trim();
  }
  if (typeof payload.model === "string" && payload.model.trim()) {
    return payload.model.trim();
  }
  if (Array.isArray(payload.configOptions)) {
    const opt = payload.configOptions.find((o: any) => o?.category === "model" || o?.id === "model");
    const val = opt?.currentValue ?? opt?.value;
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

type Wire = { jsonrpc?: string; id?: number | string; method?: string; params?: any; result?: any; error?: any };

function mapAcpPermissionOutcome(decision: ApprovalDecision, options?: any[]) {
  if (decision === "deny" || decision === "revoked") {
    return { outcome: { outcome: "cancelled" } };
  }
  const preferredKinds = decision === "allow-session" ? ["allow_always", "allow_once"] : ["allow_once", "allow_always"];
  if (Array.isArray(options) && options.length > 0) {
    for (const kind of preferredKinds) {
      const match = options.find(o => o?.kind === kind && typeof o?.optionId === "string");
      if (match) return { outcome: { outcome: "selected", optionId: match.optionId } };
    }
    const first = options.find(o => typeof o?.optionId === "string");
    if (first) return { outcome: { outcome: "selected", optionId: first.optionId } };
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
  private pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>();
  private activeTurn: TurnRunOptions | null = null;
  private activeText = "";
  private activeUsage: TokenUsage | undefined;
  private onWireSink: ((dir: "in" | "out", packet: unknown) => void) | null = null;
  private cancelledTurn = false;

  constructor(executable: string, args: string[], env: NodeJS.ProcessEnv) {
    this.executable = executable;
    this.args = args;
    this.env = env;
  }

  private send(packet: Wire) {
    const full = { jsonrpc: "2.0", ...packet };
    this.onWireSink?.("out", full);
    this.child?.stdin?.write(JSON.stringify(full) + "\n");
  }

  private request(method: string, params: unknown): Promise<any> {
    const id = ++this.nextId;
    return new Promise((ok, fail) => {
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

    createInterface({ input: child.stdout! }).on("line", line => {
      let pkt: Wire;
      try {
        pkt = JSON.parse(line);
      } catch {
        return;
      }
      this.onWireSink?.("in", pkt);
      // JSON that is not an object (null, a number, a string, an array) is not a JSON-RPC message: ignore it.
      if (typeof pkt !== "object" || pkt === null) return;
      if (pkt.id != null && !pkt.method) {
        const entry = this.pending.get(Number(pkt.id));
        if (entry) {
          this.pending.delete(Number(pkt.id));
          if (pkt.error) {
            entry.fail(Error(`ACP RPC ${pkt.error.code}: ${String(pkt.error.message || "").slice(0, 400)}`));
          } else {
            entry.ok(pkt.result);
          }
        }
        return;
      }
      if (!pkt.method) return;
      this.handleNotificationOrRequest(pkt);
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
    this.remoteSessionId = String(session?.sessionId || randomUUID());
    const initialReported = extractAcpModelId(session);
    let resolvedModel: string | null = initialReported;
    let modelSelectionVerified = Boolean(!model && initialReported);
    let modelVerificationReason: string | undefined;

    if (model) {
      let setRes: any;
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

  private handleNotificationOrRequest(pkt: Wire) {
    const turn = this.activeTurn;
    if (pkt.method === "session/update" && turn) {
      const upd = pkt.params?.update;
      if (!upd) return;
      if (upd.sessionUpdate === "agent_message_chunk" && typeof upd.content?.text === "string") {
        this.activeText += upd.content.text;
        turn.onEvent({
          type: "text.delta",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          text: upd.content.text,
        });
      } else if (upd.sessionUpdate === "tool_call") {
        turn.onEvent({
          type: "tool.call",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          toolCallId: String(upd.toolCallId || randomUUID()),
          name: String(upd.title || upd.name || "tool"),
          input: upd.rawInput,
        });
      } else if (upd.sessionUpdate === "tool_call_update") {
        turn.onEvent({
          type: "tool.result",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          toolCallId: String(upd.toolCallId || ""),
          status: String(upd.status || "updated"),
          output: upd.rawOutput,
        });
      } else if (upd.sessionUpdate === "usage" || upd.usage) {
        const u = upd.usage ?? upd;
        this.activeUsage = {
          inputTokens: typeof u.inputTokens === "number" ? u.inputTokens : undefined,
          outputTokens: typeof u.outputTokens === "number" ? u.outputTokens : undefined,
          totalTokens: typeof u.totalTokens === "number" ? u.totalTokens : undefined,
        };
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
      const toolName = String(pkt.params?.toolCall?.title || pkt.params?.toolCall?.kind || "permission");
      const summary = String(pkt.params?.toolCall?.title || "Agent requested tool permission");
      turn
        .requestApproval({ approvalId, toolName, summary, raw: pkt.params })
        .then(decision => {
          this.send({ id: pkt.id, result: mapAcpPermissionOutcome(decision, pkt.params?.options) });
        })
        .catch(() => {
          this.send({ id: pkt.id, result: { outcome: { outcome: "cancelled" } } });
        });
      return;
    }

    if (pkt.id != null) {
      this.send({ id: pkt.id, error: { code: -32601, message: "Client does not support method " + pkt.method } });
    }
  }

  async runTurn(opts: TurnRunOptions): Promise<TurnRunResult> {
    this.activeTurn = opts;
    this.onWireSink = opts.onWire;
    this.activeText = "";
    this.activeUsage = undefined;
    this.cancelledTurn = false;
    opts.onEvent({ type: "turn.started", sessionId: opts.sessionId, turnId: opts.turnId });
    try {
      const res = await this.request("session/prompt", {
        sessionId: this.remoteSessionId,
        prompt: [{ type: "text", text: opts.prompt }],
      });
      const stopReason = String(res?.stopReason || "end_turn");
      if (res?.usage && !this.activeUsage) {
        this.activeUsage = {
          inputTokens: typeof res.usage.inputTokens === "number" ? res.usage.inputTokens : undefined,
          outputTokens: typeof res.usage.outputTokens === "number" ? res.usage.outputTokens : undefined,
          totalTokens: typeof res.usage.totalTokens === "number" ? res.usage.totalTokens : undefined,
        };
      }
      const cancelled = this.cancelledTurn || ["cancelled", "canceled", "interrupted"].includes(stopReason);
      const outcome = cancelled ? "cancelled" : "completed";
      opts.onEvent({
        type: "turn.completed",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        outcome,
        text: this.activeText,
      });
      return { outcome, text: this.activeText, ...(this.activeUsage ? { usage: this.activeUsage } : {}) };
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
