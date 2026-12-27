// --- V-05 workspace inspection, interactive terminal, and client outbox types ---

export type WorkspaceFileEntry = {
  path: string;
  name: string;
  kind: "file" | "dir";
  sizeBytes?: number;
};

export type WorkspaceFileContent = {
  /** As the client sent it, with forward slashes. */
  path: string;
  content: string;
  /** Of the whole file, like the digest, also when the content is cut off. */
  sizeBytes: number;
  digest: string;
  truncated: boolean;
};

export type WorkspaceGitStatus = {
  isGitRepo: boolean;
  branch: string | null;
  entries: Array<{ status: string; path: string }>;
  /** Set when git was not run because its hardening or OS sandbox could not be guaranteed (#51, #53). */
  gitUnavailable?: string;
  /** True when git ran inside the host OS sandbox for an untrusted project (#53). */
  gitSandboxed?: boolean;
};

export type WorkspaceDiffResult = {
  isGitRepo: boolean;
  diff: string;
  untracked: string[];
  /** See {@link WorkspaceGitStatus.gitUnavailable}. */
  gitUnavailable?: string;
  /** See {@link WorkspaceGitStatus.gitSandboxed}. */
  gitSandboxed?: boolean;
};

export type TerminalSessionInfo = {
  terminalId: string;
  projectId: string;
  cwd: string;
  shell: string;
  pid: number;
  cols: number;
  rows: number;
  ptyGeneration: number;
  backend: "node-pty";
  state: "running" | "exited";
  exitCode: number | null;
};

/** What a terminal has shown until the event with this `seq`. */
export type TerminalReplay = {
  buffer: string;
  seq: number;
  ptyGeneration: number;
  cols: number;
  rows: number;
  isReplay: true;
};

export type TerminalDataEvent = {
  terminalId: string;
  projectId: string;
  stream: "stdout" | "stderr" | "system";
  data: string;
  seq: number;
  ptyGeneration: number;
  isReplay?: boolean;
};
