import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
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

export type TransportStartOptions = {
  mcpServers?: McpServerConfig[];
  mcpConfigPath?: string;
  resumeThreadId?: string;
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
  /** Where the permissions hold, as the agent names it. The same path in another environment is another file. */
  environment?: string;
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
  requestedModel?: string | null;
  resolvedModel?: string | null;
  modelSelectionVerified?: boolean;
  modelVerificationReason?: string;
  discoveredModels?: unknown;
};

export interface HarnessTransportHandle {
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

export function spawnHarnessProcess(
  executable: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcess {
  const isNodeScript = executable.endsWith(".mjs") || executable.endsWith(".js") || executable.endsWith(".ts");
  if (isNodeScript) {
    return spawn(process.execPath, [executable, ...args], {
      cwd,
      env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  }
  if (executable === process.execPath) {
    return spawn(executable, args, {
      cwd,
      env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  }
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(executable)) {
    return spawn("cmd.exe", ["/d", "/c", executable, ...args], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  }
  return spawn(executable, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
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
  // On Linux and macOS an agent can ignore the first signal. Windows knows only the second kind.
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (child.exitCode !== null || child.signalCode !== null) break;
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
    child.kill(signal);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([closed, new Promise(r => (timer = setTimeout(r, 1500)))]).catch(() => {});
    clearTimeout(timer);
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
}
