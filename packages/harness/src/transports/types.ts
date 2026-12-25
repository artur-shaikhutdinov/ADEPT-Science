import { spawn, type ChildProcess } from "node:child_process";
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

export type ApprovalPromptRequest = {
  approvalId: string;
  toolName: string;
  /** What the tool does, if the agent says so. */
  toolKind?: ToolKind;
  summary: string;
  /** All that the agent gets if this is allowed, when it asks for permissions. */
  permissions?: RequestedPermission[];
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
  /** What to tell the agent. It may be less than the user decided, never more. */
  requestApproval: (req: ApprovalPromptRequest) => Promise<ApprovalDecision>;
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
