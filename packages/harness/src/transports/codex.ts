import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { spawnSync, type ChildProcess } from "node:child_process";
import { ServiceError, type PermissionMode, type TokenUsage } from "../../../contracts/src/index.ts";
import {
  canonicalModelMatches,
  spawnHarnessProcess,
  type HarnessTransportHandle,
  type TransportStartOptions,
  type TransportStartResult,
  type TurnRunOptions,
  type TurnRunResult,
} from "./types.ts";

type Wire = { jsonrpc?: string; id?: number | string; method?: string; params?: any; result?: any; error?: any };

function mapCodexPolicy(mode: PermissionMode): { sandbox: string; approvalPolicy: string } {
  if (mode === "full") return { sandbox: "danger-full-access", approvalPolicy: "never" };
  if (mode === "auto") return { sandbox: "workspace-write", approvalPolicy: "never" };
  if (mode === "auto-edit") return { sandbox: "workspace-write", approvalPolicy: "on-request" };
  return { sandbox: "read-only", approvalPolicy: "on-request" };
}

export class CodexAppServerTransport implements HarnessTransportHandle {
  private readonly executable: string;
  private readonly args: string[];
  private readonly env: NodeJS.ProcessEnv;
  private child: ChildProcess | null = null;
  private threadId = "";
  private activeRemoteTurnId = "";
  private nextId = 0;
  private pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>();
  private activeTurn: TurnRunOptions | null = null;
  private activeText = "";
  private activeError = "";
  private activeErrorCode = "";
  private hadToolActivity = false;
  private resolvedModel = "";
  private activeUsage: TokenUsage | undefined;
  private turnFinish: { resolve: (status: string) => void; reject: (err: Error) => void } | null = null;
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
    permissionMode: PermissionMode,
    options?: TransportStartOptions,
  ): Promise<TransportStartResult> {
    this.onWireSink = options?.onWire ?? null;
    const child = spawnHarnessProcess(this.executable, this.args, cwd, this.env);
    this.child = child;
    const abortAll = (err: Error) => {
      for (const p of this.pending.values()) p.fail(err);
      this.pending.clear();
      this.turnFinish?.reject(err);
    };
    child.on("error", abortAll);
    child.on("close", () => abortAll(Error("Codex app-server transport closed")));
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
            entry.fail(Error(`Codex RPC ${pkt.error.code}: ${String(pkt.error.message || "").slice(0, 400)}`));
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
      clientInfo: { name: "adept-science", version: "0.0.1" },
      capabilities: { experimentalApi: true },
    });
    this.send({ method: "initialized" });

    const policy = mapCodexPolicy(permissionMode);
    let s: any = null;
    if (options?.resumeThreadId) {
      try {
        s = await this.request("thread/resume", {
          threadId: options.resumeThreadId,
          cwd,
          sandbox: policy.sandbox,
          approvalPolicy: policy.approvalPolicy,
          ...(model ? { model } : {}),
        });
      } catch {
        s = null;
      }
    }
    if (!s) {
      s = await this.request("thread/start", {
        cwd,
        sandbox: policy.sandbox,
        approvalPolicy: policy.approvalPolicy,
        ephemeral: true,
        ...(model ? { model } : {}),
      });
    }
    this.threadId = String(s?.thread?.id || options?.resumeThreadId || randomUUID());
    const reported = String(s?.model || s?.thread?.model || "").trim() || null;
    this.resolvedModel = reported || "";
    let modelSelectionVerified = false;
    let modelVerificationReason: string | undefined;

    if (reported) {
      if (model && !canonicalModelMatches(model, reported)) {
        modelVerificationReason = `Codex confirmed model '${reported}' instead of requested '${model}'`;
        if (options?.strictModelPin) {
          throw new ServiceError("MODEL_SELECTION_MISMATCH", modelVerificationReason, {
            requestedModel: model,
            resolvedModel: reported,
          });
        }
      } else {
        modelSelectionVerified = true;
      }
    } else if (model) {
      modelVerificationReason = "Codex thread/start did not echo active model ID";
    }

    return {
      remoteSessionId: this.threadId,
      requestedModel: model,
      resolvedModel: reported,
      modelSelectionVerified,
      ...(modelVerificationReason ? { modelVerificationReason } : {}),
    };
  }

  private handleNotificationOrRequest(pkt: Wire) {
    const turn = this.activeTurn;
    // A method that is not a string matches no handler (it used to crash endsWith below).
    const method = typeof pkt.method === "string" ? pkt.method : "";
    if (method === "item/agentMessage/delta" && turn) {
      const delta = String(pkt.params?.delta || "");
      if (delta) {
        this.activeText += delta;
        turn.onEvent({ type: "text.delta", sessionId: turn.sessionId, turnId: turn.turnId, text: delta });
      }
      return;
    }
    if (method === "item/started" && turn) {
      const item = pkt.params?.item ?? pkt.params ?? {};
      const itemType = String(item.type || "tool");
      if (itemType !== "agentMessage" && itemType !== "userMessage") {
        this.hadToolActivity = true;
        turn.onEvent({
          type: "tool.call",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          toolCallId: String(item.id || randomUUID()),
          name: String(item.command || item.tool || itemType),
          input: item,
        });
      }
      return;
    }
    if (method === "item/completed" && turn) {
      const item = pkt.params?.item ?? pkt.params ?? {};
      const itemType = String(item.type || "tool");
      if (itemType !== "agentMessage" && itemType !== "userMessage") {
        this.hadToolActivity = true;
        turn.onEvent({
          type: "tool.result",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          toolCallId: String(item.id || ""),
          status: String(item.status || "completed"),
          output: item.aggregatedOutput ?? item.output ?? item,
        });
      }
      return;
    }
    if (method === "turn/diff/updated" && turn) {
      const diff = String(pkt.params?.diff ?? pkt.params?.unifiedDiff ?? "");
      const files = Array.isArray(pkt.params?.files) ? pkt.params.files.map(String) : undefined;
      if (diff) {
        turn.onEvent({
          type: "diff.updated",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          diff,
          ...(files ? { files } : {}),
        });
      }
      return;
    }
    if (method === "error") {
      const errObj = pkt.params?.error ?? pkt.params ?? {};
      const msg = String(errObj?.message || pkt.params?.message || "").trim();
      const code = String(errObj?.codexErrorInfo || errObj?.code || "").trim();
      if (msg) this.activeError = msg;
      if (code) this.activeErrorCode = code;
      return;
    }
    if (method === "turn/completed") {
      const turnErr = pkt.params?.turn?.error;
      if (turnErr) {
        const msg = String(turnErr?.message || "").trim();
        const code = String(turnErr?.codexErrorInfo || turnErr?.code || "").trim();
        if (msg) this.activeError = msg;
        if (code) this.activeErrorCode = code;
      }
      const usage = pkt.params?.turn?.usage ?? pkt.params?.usage;
      if (usage && turn) {
        this.activeUsage = {
          inputTokens: typeof usage.input_tokens === "number" ? usage.input_tokens : usage.inputTokens,
          outputTokens: typeof usage.output_tokens === "number" ? usage.output_tokens : usage.outputTokens,
          totalTokens: typeof usage.total_tokens === "number" ? usage.total_tokens : usage.totalTokens,
        };
        turn.onEvent({
          type: "usage.reported",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          usage: this.activeUsage,
        });
      }
      this.turnFinish?.resolve(String(pkt.params?.turn?.status || "completed"));
      return;
    }
    if (pkt.id != null && method.endsWith("/requestApproval")) {
      if (!turn) {
        this.send({ id: pkt.id, result: { decision: "decline" } });
        return;
      }
      const approvalId = randomUUID();
      const toolName = method.split("/")[1] || "commandExecution";
      const summary = String(pkt.params?.command || pkt.params?.reason || toolName);
      turn
        .requestApproval({ approvalId, toolName, summary, raw: pkt.params })
        .then(decision => {
          const mapped =
            decision === "allow-session" ? "acceptForSession" : decision === "allow-once" ? "accept" : "decline";
          this.send({ id: pkt.id, result: { decision: mapped } });
        })
        .catch(() => {
          this.send({ id: pkt.id, result: { decision: "decline" } });
        });
      return;
    }
    if (pkt.id != null) {
      this.send({ id: pkt.id, error: { code: -32601, message: "Client does not support " + String(pkt.method) } });
    }
  }

  async runTurn(opts: TurnRunOptions): Promise<TurnRunResult> {
    this.activeTurn = opts;
    this.onWireSink = opts.onWire;
    this.activeText = "";
    this.activeError = "";
    this.activeErrorCode = "";
    this.hadToolActivity = false;
    this.activeUsage = undefined;
    this.cancelledTurn = false;
    opts.onEvent({ type: "turn.started", sessionId: opts.sessionId, turnId: opts.turnId });

    const done = new Promise<string>((resolve, reject) => {
      this.turnFinish = { resolve, reject };
    });
    done.catch(() => {});

    try {
      const started = await this.request("turn/start", {
        threadId: this.threadId,
        input: [{ type: "text", text: opts.prompt, text_elements: [] }],
      });
      this.activeRemoteTurnId = String(started?.turn?.id || "");
      const status = await done;
      const cancelled = this.cancelledTurn || ["interrupted", "cancelled", "canceled"].includes(status);
      const outcome = cancelled ? "cancelled" : status === "failed" ? "failed" : "completed";
      const errMsg = outcome === "failed" ? this.activeError || "Codex turn failed" : undefined;
      const errCode = outcome === "failed" && this.activeErrorCode ? this.activeErrorCode : undefined;
      opts.onEvent({
        type: "turn.completed",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        outcome,
        text: this.activeText,
        ...(errMsg ? { error: errMsg } : {}),
      });
      return {
        outcome,
        text: this.activeText,
        ...(this.activeUsage ? { usage: this.activeUsage } : {}),
        ...(errMsg ? { error: errMsg } : {}),
        ...(errCode ? { errorCode: errCode } : {}),
        hadPartialOutput: this.activeText.length > 0 || this.hadToolActivity,
      };
    } catch (err) {
      const outcome = this.cancelledTurn ? "cancelled" : "failed";
      const message = this.activeError || (err as Error).message;
      const errCode = outcome === "failed" && this.activeErrorCode ? this.activeErrorCode : undefined;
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
        ...(errCode ? { errorCode: errCode } : {}),
        hadPartialOutput: this.activeText.length > 0 || this.hadToolActivity,
      };
    } finally {
      this.activeTurn = null;
      this.turnFinish = null;
      this.activeRemoteTurnId = "";
    }
  }

  async cancelTurn(_turnId: string): Promise<void> {
    this.cancelledTurn = true;
    if (this.activeRemoteTurnId) {
      try {
        await this.request("turn/interrupt", {
          threadId: this.threadId,
          turnId: this.activeRemoteTurnId,
        });
      } catch {
        // The turn may already be over; cancelTurn's caller only needs a best-effort interrupt.
      }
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
