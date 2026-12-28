import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import type {
  ApprovalDecision,
  McpServerConfig,
  NormalizedTurnEvent,
  PermissionMode,
  RequestedPermission,
  TokenUsage,
  ToolKind,
  TurnOutcome,
} from "../../../contracts/src/index.ts";
import { batchFileCommand, isBatchFile, systemProgram } from "./batch-file.ts";

export type TransportStartOptions = {
  mcpServers?: McpServerConfig[];
  mcpConfigPath?: string;
  /** A conversation of the agent, to go on with. If that does not work, it starts a new one. */
  resumeThreadId?: string;
  /** The conversation is one that the agent may have to go on with later, so it must not forget it. */
  keepThread?: boolean;
  onWire?: (direction: "in" | "out", packet: unknown) => void;
  strictModelPin?: boolean;
};

/**
 * What an agent is told. "Allow for the session" is not among it: an agent with a lasting permission stops asking, and then
 * neither the Plan Gate nor a lowered mode reaches it, and the journal misses what it does. Only the host remembers.
 */
export type AgentDecision = Exclude<ApprovalDecision, "allow-session">;

export type ApprovalPromptRequest = {
  approvalId: string;
  toolName: string;
  /** What the tool does, if the agent says so. */
  toolKind?: ToolKind;
  summary: string;
  /** All that the agent gets if this is allowed, when it asks for permissions. */
  permissions?: RequestedPermission[];
  /**
   * Where this happens, as the agent names it: the same command or path in another environment is another one. Null if it
   * gives no name that can be read, and absent if it never says so for such a request.
   */
  environment?: string | null;
  /** The request is not as the protocol says, so nobody knows what it asks for: only the user may allow it. */
  malformed?: boolean;
  raw?: unknown;
};

export type TurnRunOptions = {
  sessionId: string;
  turnId: string;
  prompt: string;
  model: string | null;
  strictModelPin?: boolean;
  permissionMode: PermissionMode;
  onEvent: (event: NormalizedTurnEvent) => void;
  onWire: (direction: "in" | "out", packet: unknown) => void;
  requestApproval: (req: ApprovalPromptRequest) => Promise<AgentDecision>;
};

export type TurnRunResult = {
  outcome: TurnOutcome;
  text: string;
  usage?: TokenUsage;
  error?: string;
  errorCode?: string;
  hadPartialOutput?: boolean;
  resolvedModel?: string | null;
  modelSelectionVerified?: boolean;
  modelVerificationReason?: string;
};

export type TransportStartResult = {
  remoteSessionId: string;
  /** The agent goes on with the conversation of `resumeThreadId`. */
  resumed?: boolean;
  requestedModel?: string | null;
  resolvedModel?: string | null;
  modelSelectionVerified?: boolean;
  modelVerificationReason?: string;
  discoveredModels?: unknown;
};

export interface HarnessTransportHandle {
  /** Why the agent can get no more messages, or null while it can. Absent if each turn starts an agent of its own. */
  readonly gone?: Error | null;
  start(
    cwd: string,
    model: string | null,
    permissionMode: PermissionMode,
    options?: TransportStartOptions,
  ): Promise<TransportStartResult>;
  runTurn(opts: TurnRunOptions): Promise<TurnRunResult>;
  cancelTurn(turnId: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * Compares requested vs harness-reported model IDs using canonical normalization.
 * Allows exact match or exact trailing-slug match when one side includes a provider prefix
 * (e.g. "kimi-code/k2.8-preview" vs "k2.8-preview"), but never treats distinct slugs
 * (e.g. "kimi-code/kimi-for-coding" vs "k2.8-preview") as a match.
 */
export function canonicalModelMatches(requested: string, reported: string): boolean {
  const norm = (s: string) =>
    s
      .trim()
      .toLowerCase()
      .replace(/^models\//, "");
  const req = norm(requested);
  const rep = norm(reported);
  if (!req || !rep) return false;
  if (req === rep) return true;
  const reqSlug = req.includes("/") ? req.slice(req.lastIndexOf("/") + 1) : req;
  const repSlug = rep.includes("/") ? rep.slice(rep.lastIndexOf("/") + 1) : rep;
  if (reqSlug === repSlug) return true;
  return false;
}

/** With this variable, whatever its value, Windows and Node look for a program only in PATH. Its name ignores case. */
export const NO_CURRENT_FOLDER = "NoDefaultCurrentDirectoryInExePath";

/**
 * An agent works in the folder of the project, and there Windows looks first for a program that is started by its name:
 * for the `node` in a batch file of npm, or for git. So a project could run a program as soon as an agent starts in it.
 * The user cannot switch this off: another spelling of the name would hide this one.
 */
function withoutCurrentFolder(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return env;
  const others = Object.entries(env).filter(([name]) => name.toLowerCase() !== NO_CURRENT_FOLDER.toLowerCase());
  return { ...Object.fromEntries(others), [NO_CURRENT_FOLDER]: "1" };
}

/**
 * How to start an agent, for `spawn` and `spawnSync`: every start goes through here. Throws if it is a batch file and an
 * argument would not arrive as it is; a prompt is never one.
 */
export function harnessCommand(executable: string, args: string[], env: NodeJS.ProcessEnv) {
  const isNodeScript = /\.(mjs|js|ts)$/.test(executable);
  const start = isBatchFile(executable)
    ? batchFileCommand(executable, args)
    : isNodeScript
      ? { command: process.execPath, args: [executable, ...args] }
      : { command: executable, args };
  return {
    command: start.command,
    args: start.args,
    options: {
      env: withoutCurrentFolder(start.command === process.execPath ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env),
      windowsHide: true,
      windowsVerbatimArguments: "windowsVerbatimArguments" in start,
    },
  };
}

/** Starts an agent. Throws where `harnessCommand` does. */
export function spawnHarnessProcess(
  executable: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcess {
  const start = harnessCommand(executable, args, env);
  const from = Date.now();
  const child = spawn(start.command, start.args, { ...start.options, cwd, stdio: ["pipe", "pipe", "pipe"] });
  if (isBatchFile(executable)) child.once("exit", () => cmdLives.set(child, { from, to: Date.now() }));
  return child;
}

/**
 * Calls `abort`, perhaps more than once, when an agent that runs for many turns can answer nothing more. The function that it
 * returns says why the agent gets no more messages, or null while it does: Node closes the input of a process that has
 * ended, and what is written after that is lost without an event.
 */
export function watchAgent(child: ChildProcess, closed: string, abort: (reason: Error) => void): () => Error | null {
  let failure: Error | undefined;
  const failed = (err: Error) => {
    failure ??= err;
    abort(err);
  };
  const ended = () => abort(Error(closed));
  child.on("error", failed);
  child.stdin?.on("error", failed);
  child.on("close", ended);
  // What the agent has started can outlive it and hold its stderr, and then there is no "close" yet.
  child.once("exit", () => {
    if (child.stdout?.closed) ended();
    else child.stdout?.once("close", ended);
  });
  return () => {
    const how = child.signalCode ?? (child.exitCode === null ? null : `exit code ${child.exitCode}`);
    if (how) return Error(`The agent had already ended (${how}), so it did not get this message`);
    if (!failure && child.stdin?.writable) return null;
    return Error("The agent takes no more messages" + (failure ? `: ${failure.message}` : ""));
  };
}

/** From when to when a cmd.exe with an agent has lived. Until Node reports its end, Windows gives its PID to no other. */
const cmdLives = new WeakMap<ChildProcess, { from: number; to: number }>();
/** `Date.now()` can be a few ms off the clock that stamps a process. */
const CLOCK_TOLERANCE_MS = 20;

/**
 * Ends an agent whose cmd.exe has gone without it. taskkill cannot find it: it goes from a living parent to its children.
 * Windows keeps the PID of the parent, but may have given it to another process, so the start time counts too: in UTC,
 * because one hour of the local clock comes twice when summer time ends.
 */
export async function endOrphans(cmdPid: number, life: { from: number; to: number }): Promise<void> {
  const time = (ms: number) => `[DateTimeOffset]::FromUnixTimeMilliseconds(${ms}).UtcDateTime`;
  const command =
    `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${cmdPid}' | ` +
    "Where-Object { $created = $_.CreationDate.ToUniversalTime(); " +
    `$created -ge ${time(life.from - CLOCK_TOLERANCE_MS)} -and ` +
    `$created -le ${time(life.to + CLOCK_TOLERANCE_MS)} } | ` +
    "ForEach-Object { taskkill /T /F /PID $_.ProcessId }";
  const powershell = systemProgram("WindowsPowerShell\\v1.0\\powershell.exe");
  await promisify(execFile)(powershell, ["-NoProfile", "-NonInteractive", "-Command", command], {
    timeout: 15_000,
    windowsHide: true,
  }).catch(() => {
    // The caller looks whether the agent has ended.
  });
}

/** Waits a moment for the end of a child and of its output, which an agent without its cmd.exe still holds. */
async function waitForClose(child: ChildProcess): Promise<boolean> {
  if (child.stdout?.closed && child.stderr?.closed) return true;
  let timer: NodeJS.Timeout | undefined;
  const closed = once(child, "close").then(
    () => true,
    () => false,
  );
  const inTime = await Promise.race([closed, new Promise<false>(r => (timer = setTimeout(r, 1500, false)))]);
  clearTimeout(timer);
  return inTime;
}

/**
 * Ends an agent and waits until it is gone, but not without a limit. On Windows all that it has started ends with it: a CLI
 * installed by npm is the child of a cmd.exe.
 */
export async function stopHarnessProcess(child: ChildProcess): Promise<void> {
  try {
    child.stdin?.end();
  } catch {
    // The stdin pipe may already be closed; the process is stopped below.
  }
  let closed = false;
  // On Linux and macOS an agent can ignore the first signal. Windows knows only the second kind.
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    if (process.platform === "win32" && child.pid) {
      try {
        spawnSync(systemProgram("taskkill.exe"), ["/T", "/F", "/PID", String(child.pid)], {
          stdio: "ignore",
          timeout: 2000,
          windowsHide: true,
        });
      } catch {
        // The process may already have exited.
      }
    }
    child.kill(signal);
    closed = await waitForClose(child);
  }
  // The cmd.exe can go alone: ended by someone else, by taskkill just before it started the agent, or above, if taskkill
  // took too long on a busy computer.
  const life = cmdLives.get(child);
  if (life && child.pid && !closed && !(await waitForClose(child))) {
    await endOrphans(child.pid, life);
    if (!(await waitForClose(child)))
      console.error(`An agent may still run: its cmd.exe (${child.pid}) ended without it`);
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
}
