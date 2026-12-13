import { spawn, type ChildProcess } from "node:child_process";
import type {
  ApprovalDecision,
  McpServerConfig,
  NormalizedTurnEvent,
  PermissionMode,
  TokenUsage,
  TurnOutcome,
} from "../../../contracts/src/index.ts";

export type TransportStartOptions = {
  mcpServers?: McpServerConfig[];
  mcpConfigPath?: string;
  resumeThreadId?: string;
};

export type ApprovalPromptRequest = {
  approvalId: string;
  toolName: string;
  summary: string;
  raw?: unknown;
};

export type TurnRunOptions = {
  sessionId: string;
  turnId: string;
  prompt: string;
  model: string | null;
  permissionMode: PermissionMode;
  onEvent: (event: NormalizedTurnEvent) => void;
  onWire: (direction: "in" | "out", packet: unknown) => void;
  requestApproval: (req: ApprovalPromptRequest) => Promise<ApprovalDecision>;
};

export type TurnRunResult = {
  outcome: TurnOutcome;
  text: string;
  usage?: TokenUsage;
  error?: string;
  errorCode?: string;
  hadPartialOutput?: boolean;
};

export interface HarnessTransportHandle {
  start(
    cwd: string,
    model: string | null,
    permissionMode: PermissionMode,
    options?: TransportStartOptions,
  ): Promise<{ remoteSessionId: string; resolvedModel?: string }>;
  runTurn(opts: TurnRunOptions): Promise<TurnRunResult>;
  cancelTurn(turnId: string): Promise<void>;
  close(): Promise<void>;
}

export function spawnHarnessProcess(
  executable: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcess {
  if (executable.endsWith(".mjs") || executable.endsWith(".js")) {
    return spawn(process.execPath, [executable, ...args], {
      cwd,
      env,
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
