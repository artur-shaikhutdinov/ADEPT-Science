import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { ChildProcess } from "node:child_process";
import { ServiceError, type PermissionMode, type TokenUsage } from "../../../contracts/src/index.ts";
import {
  canonicalModelMatches,
  spawnHarnessProcess,
  stopHarnessProcess,
  type HarnessTransportHandle,
  type TransportStartOptions,
  type TransportStartResult,
  type TurnRunOptions,
  type TurnRunResult,
} from "./types.ts";
import { readAgentLines } from "./agent-lines.ts";
import { batchFileCommand, isBatchFile } from "./batch-file.ts";
import { arrayOrNull, field, textOf } from "../json-field.ts";

// What this transport reads from a stream-json CLI (Claude Code, Cursor): one JSON packet per stdout line. The shapes
// differ between CLIs and versions, so nothing is validated up front: each value stays `unknown` and is read with
// `field()`, and a missing or differently typed field falls back as it always has.
//
// - The model: `model` or `message.model`.
// - Text: `delta.text`, `event.delta.text`, or for `type: "assistant"` the `text` of each `message.content` entry;
//   a `type: "result"` packet's `result` is the text when no other text came.
// - Token counts: `usage.input_tokens` (else `inputTokens`), and so on for output and total.
//
// The prompt goes to the CLI over stdin, up to its end, as UTF-8. Both CLIs read it there in print mode if no argument is a
// prompt. As an argument it would be read by others first: by cmd.exe, if the CLI is a .cmd file on Windows, and by the CLI
// itself as an option, if it starts with a dash. It would also stand in the list of processes.

/** Token counts from a stream-json usage object; a count that is not a number is left out. */
function streamJsonUsage(usage: unknown): TokenUsage {
  const count = (snake: string, camel: string) => {
    const v = field(usage, snake) ?? field(usage, camel);
    return typeof v === "number" ? v : undefined;
  };
  return {
    inputTokens: count("input_tokens", "inputTokens"),
    outputTokens: count("output_tokens", "outputTokens"),
    totalTokens: count("total_tokens", "totalTokens"),
  };
}

export class StreamJsonTransport implements HarnessTransportHandle {
  private readonly executable: string;
  private readonly baseArgs: string[];
  private readonly env: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  private cwd = process.cwd();
  private activeChild: ChildProcess | null = null;
  private cancelled = false;

  /** Each turn starts a process of its own, so a function is asked each time. */
  constructor(executable: string, baseArgs: string[], env: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv)) {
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
    // The process starts with the first turn, but a model name or an argument that it cannot get is refused now.
    if (isBatchFile(this.executable)) batchFileCommand(this.executable, this.argsFor(model));
    return {
      remoteSessionId: "stream-" + randomUUID(),
      requestedModel: model,
      resolvedModel: null,
      modelSelectionVerified: false,
      ...(model ? { modelVerificationReason: "Stream-JSON confirms model only during turn output" } : {}),
    };
  }

  private argsFor(model: string | null): string[] {
    return [...this.baseArgs, ...(model ? ["--model", model] : [])];
  }

  async runTurn(opts: TurnRunOptions): Promise<TurnRunResult> {
    this.cancelled = false;
    opts.onEvent({ type: "turn.started", sessionId: opts.sessionId, turnId: opts.turnId });
    let env: NodeJS.ProcessEnv;
    try {
      env = typeof this.env === "function" ? this.env() : this.env;
    } catch (err) {
      if (!(err instanceof ServiceError)) throw err;
      const failed = { outcome: "failed" as const, text: "", error: err.message };
      opts.onEvent({ type: "turn.completed", sessionId: opts.sessionId, turnId: opts.turnId, ...failed });
      return { ...failed, errorCode: err.failure.code };
    }
    const child = spawnHarnessProcess(this.executable, this.argsFor(opts.model), this.cwd, env);
    this.activeChild = child;
    // An agent that ends before it has read the prompt closes the pipe. Its exit code and output say what happened.
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.prompt, "utf8");

    let text = "";
    let usage: TokenUsage | undefined;
    let stderrText = "";
    let reportedModel: string | null = null;
    let mismatchError: string | undefined;
    /** Why a message could not be handled. Something is missing then, so the turn ends as failed. */
    let messageError = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderrText += d.toString("utf8");
    });

    const handle = (pkt: unknown) => {
      opts.onWire("in", pkt);
      const model = field(pkt, "model");
      const messageModel = field(pkt, "message", "model");
      const pktModel =
        (typeof model === "string" && model.trim()) ||
        (typeof messageModel === "string" && messageModel.trim()) ||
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
      const type = field(pkt, "type");
      const content = arrayOrNull(field(pkt, "message", "content"));
      const delta =
        field(pkt, "delta", "text") ??
        field(pkt, "event", "delta", "text") ??
        (type === "assistant" && content ? content.map(c => textOf(field(c, "text") || "")).join("") : undefined);
      const result = field(pkt, "result");
      if (typeof delta === "string" && delta.length > 0) {
        text += delta;
        opts.onEvent({ type: "text.delta", sessionId: opts.sessionId, turnId: opts.turnId, text: delta });
      } else if (type === "result" && typeof result === "string" && !text) {
        text = result;
        opts.onEvent({ type: "text.delta", sessionId: opts.sessionId, turnId: opts.turnId, text });
      }
      const pktUsage = field(pkt, "usage");
      if (pktUsage) usage = streamJsonUsage(pktUsage);
    };
    readAgentLines(child.stdout!, handle, (_message, error) => {
      messageError ||= error.message;
    });

    let code: number | null = null;
    try {
      [code] = (await once(child, "close")) as [number | null];
    } catch (err) {
      // It could not be started, for example because it was removed since the session began.
      messageError = `The agent could not be started: ${(err as Error).message}`;
      stderrText = messageError;
    }
    this.activeChild = null;
    const outcome = mismatchError
      ? "failed"
      : this.cancelled
        ? "cancelled"
        : code === 0 && !messageError
          ? "completed"
          : "failed";
    const error = mismatchError
      ? mismatchError
      : outcome === "failed"
        ? code === 0
          ? messageError
          : stderrText.trim() || `Exited with status ${code}`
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
    await this.close();
  }

  async close(): Promise<void> {
    const child = this.activeChild;
    this.activeChild = null;
    if (child) await stopHarnessProcess(child);
  }
}
