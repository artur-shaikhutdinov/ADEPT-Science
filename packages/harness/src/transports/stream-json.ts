import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { ChildProcess } from "node:child_process";
import type { PermissionMode, TokenUsage } from "../../../contracts/src/index.ts";
import {
  canonicalModelMatches,
  spawnHarnessProcess,
  type HarnessTransportHandle,
  type TransportStartOptions,
  type TransportStartResult,
  type TurnRunOptions,
  type TurnRunResult,
} from "./types.ts";

export class StreamJsonTransport implements HarnessTransportHandle {
  private readonly executable: string;
  private readonly baseArgs: string[];
  private readonly env: NodeJS.ProcessEnv;
  private cwd = process.cwd();
  private activeChild: ChildProcess | null = null;
  private cancelled = false;

  constructor(executable: string, baseArgs: string[], env: NodeJS.ProcessEnv) {
    this.executable = executable;
    this.baseArgs = baseArgs;
    this.env = env;
  }

  async start(
    cwd: string,
    model: string | null,
    _permissionMode: PermissionMode,
    _options?: TransportStartOptions,
  ): Promise<TransportStartResult> {
    this.cwd = cwd;
    return {
      remoteSessionId: "stream-" + randomUUID(),
      requestedModel: model,
      resolvedModel: null,
      modelSelectionVerified: false,
      ...(model ? { modelVerificationReason: "Stream-JSON confirms model only during turn output" } : {}),
    };
  }

  async runTurn(opts: TurnRunOptions): Promise<TurnRunResult> {
    this.cancelled = false;
    opts.onEvent({ type: "turn.started", sessionId: opts.sessionId, turnId: opts.turnId });
    const args = [...this.baseArgs, ...(opts.model ? ["--model", opts.model] : []), opts.prompt];
    const child = spawnHarnessProcess(this.executable, args, this.cwd, this.env);
    this.activeChild = child;
    child.stdin?.end();

    let text = "";
    let usage: TokenUsage | undefined;
    let stderrText = "";
    let reportedModel: string | null = null;
    let mismatchError: string | undefined;
    child.stderr?.on("data", (d: Buffer) => {
      stderrText += d.toString("utf8");
    });

    createInterface({ input: child.stdout! }).on("line", line => {
      let pkt: any;
      try {
        pkt = JSON.parse(line);
      } catch {
        return;
      }
      opts.onWire("in", pkt);
      const pktModel =
        (typeof pkt?.model === "string" && pkt.model.trim()) ||
        (typeof pkt?.message?.model === "string" && pkt.message.model.trim()) ||
        null;
      if (pktModel && !reportedModel) {
        reportedModel = pktModel;
        if (opts.strictModelPin && opts.model && !canonicalModelMatches(opts.model, pktModel)) {
          mismatchError = `Stream-JSON reported model '${reportedModel}' instead of requested '${opts.model}'`;
          try {
            child.kill();
          } catch {
            // The process may already have exited; the mismatch is reported either way.
          }
          return;
        }
      }
      if (mismatchError) return;
      // Support both Claude Code stream-json and Cursor stream-json shapes.
      const delta =
        pkt?.delta?.text ??
        pkt?.event?.delta?.text ??
        (pkt?.type === "assistant" && Array.isArray(pkt?.message?.content)
          ? pkt.message.content.map((c: any) => c?.text || "").join("")
          : undefined);
      if (typeof delta === "string" && delta.length > 0) {
        text += delta;
        opts.onEvent({ type: "text.delta", sessionId: opts.sessionId, turnId: opts.turnId, text: delta });
      } else if (pkt?.type === "result" && typeof pkt?.result === "string" && !text) {
        text = pkt.result;
        opts.onEvent({ type: "text.delta", sessionId: opts.sessionId, turnId: opts.turnId, text });
      }
      if (pkt?.usage) {
        usage = {
          inputTokens: pkt.usage.input_tokens ?? pkt.usage.inputTokens,
          outputTokens: pkt.usage.output_tokens ?? pkt.usage.outputTokens,
          totalTokens: pkt.usage.total_tokens ?? pkt.usage.totalTokens,
        };
      }
    });

    const [code] = (await once(child, "close")) as [number | null];
    this.activeChild = null;
    const outcome = mismatchError ? "failed" : this.cancelled ? "cancelled" : code === 0 ? "completed" : "failed";
    const error = mismatchError
      ? mismatchError
      : outcome === "failed"
        ? stderrText.trim() || `Exited with status ${code}`
        : undefined;
    const modelSelectionVerified = Boolean(
      !mismatchError && reportedModel && (!opts.model || canonicalModelMatches(opts.model, reportedModel)),
    );
    const modelVerificationReason = mismatchError
      ? mismatchError
      : !reportedModel && opts.model
        ? "Stream-JSON output did not include active model metadata"
        : undefined;
    opts.onEvent({
      type: "turn.completed",
      sessionId: opts.sessionId,
      turnId: opts.turnId,
      outcome,
      text,
      ...(error ? { error } : {}),
    });
    return {
      outcome,
      text,
      ...(usage ? { usage } : {}),
      ...(error ? { error } : {}),
      ...(mismatchError ? { errorCode: "MODEL_SELECTION_MISMATCH" } : {}),
      resolvedModel: reportedModel,
      modelSelectionVerified,
      ...(modelVerificationReason ? { modelVerificationReason } : {}),
    };
  }

  async cancelTurn(_turnId: string): Promise<void> {
    this.cancelled = true;
    try {
      this.activeChild?.kill();
    } catch {
      // The process may already have exited.
    }
  }

  async close(): Promise<void> {
    if (this.activeChild) {
      try {
        this.activeChild.kill();
      } catch {
        // The process may already have exited.
      }
      this.activeChild = null;
    }
  }
}
