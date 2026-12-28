import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import {
  requestedEnvironmentOf,
  logFailure,
  ServiceError,
  type PermissionMode,
  type TokenUsage,
  type ToolKind,
} from "../../../contracts/src/index.ts";
import {
  canonicalModelMatches,
  spawnHarnessProcess,
  stopHarnessProcess,
  watchAgent,
  type HarnessTransportHandle,
  type TransportStartOptions,
  type TransportStartResult,
  type TurnRunOptions,
  type TurnRunResult,
} from "./types.ts";
import { isNotText, readAgentLines, settleFailedMessage, type PendingRequests } from "./agent-lines.ts";
import { grantForTurn, readPermissionProfile } from "./codex-permissions.ts";
import { arrayOrNull, field, isRecord, textOf } from "../json-field.ts";

// What this transport reads from `codex app-server`. Its protocol changes between Codex versions, so nothing is
// validated up front: each value stays `unknown` and is read with `field()`, and a missing or differently typed field
// falls back as it always has.
//
// - A line: a JSON-RPC message `{ id?, method?, params?, result?, error?: { code?, message? } }`.
// - `thread/start` and `thread/resume` results: `{ thread?: { id?, model? }, model? }`; `turn/start`: `{ turn?: { id? } }`.
// - Notifications: `item/agentMessage/delta` `{ delta }`; `item/started` and `item/completed` `{ item?: { type?, id?,
//   command?, tool?, status?, aggregatedOutput?, output? } }` (or those fields on params itself);
//   `turn/diff/updated` `{ diff?, unifiedDiff?, files? }`; `error` `{ error?: { message?, codexErrorInfo?, code? },
//   message? }`; `turn/completed` `{ turn?: { status?, error?, usage? }, usage? }`.
// - Token counts are `input_tokens` (else `inputTokens`), and so on for output and total.
// - `*/requestApproval` requests: params `{ command?, reason?, environmentId? }`; `item/permissions/requestApproval` has
//   `permissions`, too, and an answer of its own (codex-permissions.ts).

/** What the user is asked for, by the method of the request. Others have no kind. */
const APPROVAL_KINDS: ReadonlyMap<string, ToolKind> = new Map([
  ["commandExecution", "execute"],
  ["fileChange", "edit"],
]);

/**
 * The requests that name their environment, in openai/codex f8cc658d. A command does so since 1391d786 (2026-06-17), and
 * permissions since 9de56837 (2026-06-02). A file change does not, although Codex can also change files elsewhere.
 */
const NAMES_ENVIRONMENT: ReadonlySet<string> = new Set(["commandExecution", "permissions"]);

/** The fields of one JSON-RPC line from Codex. */
type CodexLine = { id: unknown; method: unknown; params: unknown; result: unknown; error: unknown };

/** A line this transport writes; `id` echoes Codex's own id when it answers a Codex request. */
type CodexOutgoing = { id?: unknown; method?: string; params?: unknown; result?: unknown; error?: unknown };

/** Token counts from a Codex usage object: the snake_case count if it is a number, else a camelCase number. */
function codexUsage(usage: unknown): TokenUsage {
  const count = (snake: string, camel: string) => {
    const s = field(usage, snake);
    if (typeof s === "number") return s;
    const c = field(usage, camel);
    return typeof c === "number" ? c : undefined;
  };
  return {
    inputTokens: count("input_tokens", "inputTokens"),
    outputTokens: count("output_tokens", "outputTokens"),
    totalTokens: count("total_tokens", "totalTokens"),
  };
}

function mapCodexPolicy(mode: PermissionMode): { sandbox: string; approvalPolicy: string } {
  if (mode === "full") return { sandbox: "danger-full-access", approvalPolicy: "never" };
  if (mode === "auto") return { sandbox: "workspace-write", approvalPolicy: "never" };
  if (mode === "auto-edit") return { sandbox: "workspace-write", approvalPolicy: "on-request" };
  return { sandbox: "read-only", approvalPolicy: "on-request" };
}

/** The same policy as an override in `turn/start`, which spells the sandbox in another way than `thread/start`. */
function codexTurnOverride(mode: PermissionMode) {
  const { sandbox, approvalPolicy } = mapCodexPolicy(mode);
  const sandboxPolicy =
    sandbox === "danger-full-access"
      ? { type: "dangerFullAccess" }
      : sandbox === "workspace-write"
        ? {
            type: "workspaceWrite",
            writableRoots: [],
            networkAccess: false,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
          }
        : { type: "readOnly", networkAccess: false };
  return { approvalPolicy, sandboxPolicy };
}

export class CodexAppServerTransport implements HarnessTransportHandle {
  private readonly executable: string;
  private readonly args: string[];
  private readonly env: NodeJS.ProcessEnv;
  private child: ChildProcess | null = null;
  private threadId = "";
  /** The mode Codex applies to the thread. */
  private threadMode: PermissionMode | null = null;
  private activeRemoteTurnId = "";
  private nextId = 0;
  private pending: PendingRequests = new Map();
  private whyGone: () => Error | null = () => null;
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
  /** Why a message of this turn could not be handled. Something is missing then, so the turn ends as failed. */
  private messageError = "";

  constructor(executable: string, args: string[], env: NodeJS.ProcessEnv) {
    this.executable = executable;
    this.args = args;
    this.env = env;
  }

  private send(packet: CodexOutgoing) {
    const full = { jsonrpc: "2.0", ...packet };
    this.onWireSink?.("out", full);
    this.child?.stdin?.write(JSON.stringify(full) + "\n");
  }

  /** Sends a refusal, which the agent must get even if the wire log cannot be written. */
  private refuse(packet: CodexOutgoing) {
    try {
      this.send(packet);
    } catch (err) {
      this.noteMessageError(err as Error);
      this.child?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
    }
  }

  private noteMessageError(error: Error) {
    if (this.activeTurn) this.messageError ||= error.message;
    else console.error("Codex: " + error.message);
  }

  get gone(): Error | null {
    return this.whyGone();
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const id = ++this.nextId;
    return new Promise<unknown>((ok, fail) => {
      // Nobody would answer it.
      const { gone } = this;
      if (gone) return fail(gone);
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
    this.whyGone = watchAgent(child, "Codex app-server transport closed", abortAll);
    child.stderr?.resume();

    const handle = (raw: unknown) => {
      this.onWireSink?.("in", raw);
      // JSON that is not an object (null, a number, a string, an array) is not a JSON-RPC message: ignore it.
      if (!isRecord(raw)) return;
      const pkt: CodexLine = {
        id: raw.id,
        method: raw.method,
        params: raw.params,
        result: raw.result,
        error: raw.error,
      };
      if (pkt.id != null && !pkt.method) {
        const entry = this.pending.get(Number(textOf(pkt.id)));
        if (entry) {
          this.pending.delete(Number(textOf(pkt.id)));
          if (pkt.error) {
            const code = textOf(field(pkt.error, "code"));
            entry.fail(Error(`Codex RPC ${code}: ${textOf(field(pkt.error, "message") || "").slice(0, 400)}`));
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
      // The turn waits for this one.
      if (field(message, "method") === "turn/completed") this.turnFinish?.reject(error);
    });

    await this.request("initialize", {
      clientInfo: { name: "adept-science", version: "0.0.1" },
      capabilities: { experimentalApi: true },
    });
    this.send({ method: "initialized" });

    const policy = mapCodexPolicy(permissionMode);
    let s: unknown = null;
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
    const resumed = Boolean(s);
    if (!s) {
      s = await this.request("thread/start", {
        cwd,
        sandbox: policy.sandbox,
        approvalPolicy: policy.approvalPolicy,
        // Codex cannot go on with an ephemeral one. It keeps the others in its own folder.
        ephemeral: !options?.keepThread,
        ...(model ? { model } : {}),
      });
    }
    this.threadMode = permissionMode;
    this.threadId = textOf(field(s, "thread", "id") || (resumed && options?.resumeThreadId) || randomUUID());
    const reported = textOf(field(s, "model") || field(s, "thread", "model") || "").trim() || null;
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
      ...(resumed ? { resumed } : {}),
      requestedModel: model,
      resolvedModel: reported,
      modelSelectionVerified,
      ...(modelVerificationReason ? { modelVerificationReason } : {}),
    };
  }

  private handleNotificationOrRequest(pkt: CodexLine) {
    const turn = this.activeTurn;
    // A method that is not a string matches no handler (it used to crash endsWith below).
    const method = typeof pkt.method === "string" ? pkt.method : "";
    if (method === "item/agentMessage/delta" && turn) {
      const delta = textOf(field(pkt.params, "delta") || "");
      if (delta) {
        this.activeText += delta;
        turn.onEvent({ type: "text.delta", sessionId: turn.sessionId, turnId: turn.turnId, text: delta });
      }
      return;
    }
    if (method === "item/started" && turn) {
      const item = field(pkt.params, "item") ?? pkt.params ?? {};
      const itemType = textOf(field(item, "type") || "tool");
      if (itemType !== "agentMessage" && itemType !== "userMessage") {
        this.hadToolActivity = true;
        turn.onEvent({
          type: "tool.call",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          toolCallId: textOf(field(item, "id") || randomUUID()),
          name: textOf(field(item, "command") || field(item, "tool") || itemType),
          input: item,
        });
      }
      return;
    }
    if (method === "item/completed" && turn) {
      const item = field(pkt.params, "item") ?? pkt.params ?? {};
      const itemType = textOf(field(item, "type") || "tool");
      if (itemType !== "agentMessage" && itemType !== "userMessage") {
        this.hadToolActivity = true;
        turn.onEvent({
          type: "tool.result",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          toolCallId: textOf(field(item, "id") || ""),
          status: textOf(field(item, "status") || "completed"),
          output: field(item, "aggregatedOutput") ?? field(item, "output") ?? item,
        });
      }
      return;
    }
    if (method === "turn/diff/updated" && turn) {
      const diff = textOf(field(pkt.params, "diff") ?? field(pkt.params, "unifiedDiff") ?? "");
      const files = arrayOrNull(field(pkt.params, "files"))?.map(textOf);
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
      const errObj = field(pkt.params, "error") ?? pkt.params ?? {};
      const msg = textOf(field(errObj, "message") || field(pkt.params, "message") || "").trim();
      const code = textOf(field(errObj, "codexErrorInfo") || field(errObj, "code") || "").trim();
      if (msg) this.activeError = msg;
      if (code) this.activeErrorCode = code;
      return;
    }
    if (method === "turn/completed") {
      const turnErr = field(pkt.params, "turn", "error");
      if (turnErr) {
        const msg = textOf(field(turnErr, "message") || "").trim();
        const code = textOf(field(turnErr, "codexErrorInfo") || field(turnErr, "code") || "").trim();
        if (msg) this.activeError = msg;
        if (code) this.activeErrorCode = code;
      }
      const usage = field(pkt.params, "turn", "usage") ?? field(pkt.params, "usage");
      if (usage && turn) {
        this.activeUsage = codexUsage(usage);
        turn.onEvent({
          type: "usage.reported",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          usage: this.activeUsage,
        });
      }
      this.turnFinish?.resolve(textOf(field(pkt.params, "turn", "status") || "completed"));
      return;
    }
    if (pkt.id != null && method.endsWith("/requestApproval")) {
      const toolName = method.split("/")[1] || "commandExecution";
      const forPermissions = toolName === "permissions";
      const refusal = forPermissions ? grantForTurn({}) : { decision: "decline" };
      if (!turn) {
        this.send({ id: pkt.id, result: refusal });
        return;
      }
      const profile = forPermissions ? readPermissionProfile(field(pkt.params, "permissions")) : null;
      if (forPermissions && !profile) {
        // Nobody could decide about it, and nobody is asked, so the turn must say it.
        this.noteMessageError(Error("Codex asked for permissions that cannot be shown in full, so they were refused"));
        this.send({ id: pkt.id, result: refusal });
        return;
      }
      const approvalId = randomUUID();
      const toolKind = APPROVAL_KINDS.get(toolName);
      const summary = textOf(field(pkt.params, "command") || field(pkt.params, "reason") || toolName);
      const environmentId = field(pkt.params, "environmentId");
      // Without a name it is not certain which one it is, and nobody may take it for the usual one.
      const environment = requestedEnvironmentOf(
        NAMES_ENVIRONMENT.has(toolName) ? (environmentId ?? null) : environmentId,
      );
      const malformed = !isRecord(pkt.params) || [pkt.params.command, pkt.params.reason, environmentId].some(isNotText);
      turn
        .requestApproval({
          approvalId,
          toolName,
          ...(toolKind ? { toolKind } : {}),
          summary,
          ...(profile ? { permissions: profile.asked } : {}),
          ...(environment !== undefined ? { environment } : {}),
          ...(malformed ? { malformed } : {}),
          raw: pkt.params,
        })
        .then(decision => {
          const allowed = profile ? grantForTurn(profile.grant) : { decision: "accept" };
          this.send({ id: pkt.id, result: decision === "allow-once" ? allowed : refusal });
        })
        .catch(error => {
          logFailure("APPROVAL_FAILED", `A request of the agent was refused in turn ${turn.turnId}`, error);
          this.refuse({ id: pkt.id, result: refusal });
        });
      return;
    }
    if (pkt.id != null) {
      this.send({ id: pkt.id, error: { code: -32601, message: "Client does not support " + textOf(pkt.method) } });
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
    this.messageError = "";
    opts.onEvent({ type: "turn.started", sessionId: opts.sessionId, turnId: opts.turnId });

    const done = new Promise<string>((resolve, reject) => {
      this.turnFinish = { resolve, reject };
    });
    // Until `await done` below nobody handles its error: the agent can end before it has answered `turn/start`.
    done.catch(() => {});

    try {
      const started = await this.request("turn/start", {
        threadId: this.threadId,
        input: [{ type: "text", text: opts.prompt, text_elements: [] }],
        // The session was lowered since the thread started. Codex keeps an override for the turns after this one.
        ...(opts.permissionMode !== this.threadMode ? codexTurnOverride(opts.permissionMode) : {}),
      });
      this.threadMode = opts.permissionMode;
      this.activeRemoteTurnId = textOf(field(started, "turn", "id") || "");
      if (this.cancelledTurn && this.activeRemoteTurnId) {
        this.request("turn/interrupt", { threadId: this.threadId, turnId: this.activeRemoteTurnId }).catch(() => {
          // The turn may already be over.
        });
      }
      const status = await done;
      const cancelled = this.cancelledTurn || ["interrupted", "cancelled", "canceled"].includes(status);
      const outcome = cancelled ? "cancelled" : status === "failed" || this.messageError ? "failed" : "completed";
      const failedByCodex = outcome === "failed" && status === "failed";
      const errMsg = failedByCodex
        ? this.activeError || this.messageError || "Codex turn failed"
        : outcome === "failed"
          ? this.messageError
          : undefined;
      const errCode = failedByCodex && this.activeErrorCode ? this.activeErrorCode : undefined;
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

  /** Only asks for it, like the other transports: Codex may never answer, and the caller has a limit for the end of the turn. */
  async cancelTurn(_turnId: string): Promise<void> {
    this.cancelledTurn = true;
    if (!this.activeRemoteTurnId) return;
    this.request("turn/interrupt", { threadId: this.threadId, turnId: this.activeRemoteTurnId }).catch(() => {
      // The turn may already be over.
    });
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (child) await stopHarnessProcess(child);
  }
}
