import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { resolveWorkspaceFolder } from "./workspace.ts";
import {
  ServiceError,
  type TerminalDataEvent,
  type TerminalReplay,
  type TerminalSessionInfo,
} from "../../../packages/contracts/src/index.ts";
import { userEnvironment } from "./current-folder.ts";

const require = createRequire(import.meta.url);

type IPty = {
  pid: number;
  cols: number;
  rows: number;
  onData: (listener: (data: string) => void) => { dispose: () => void };
  onExit: (listener: (e: { exitCode: number; signal?: number }) => void) => { dispose: () => void };
  write: (data: string) => void;
  resize: (columns: number, rows: number) => void;
  kill: (signal?: string) => void;
};

type NodePtyModule = {
  spawn: (
    file: string,
    args: string[] | string,
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string | undefined>;
      useConpty?: boolean;
    },
  ) => IPty;
};

let cachedNodePty: NodePtyModule | null = null;
function loadNodePty(): NodePtyModule {
  if (!cachedNodePty) {
    if (process.platform === "darwin") {
      try {
        const pkgRoot = path.dirname(require.resolve("node-pty/package.json"));
        for (const rel of [`prebuilds/darwin-${process.arch}/spawn-helper`, "build/Release/spawn-helper"]) {
          const helper = path.join(pkgRoot, rel);
          if (fs.existsSync(helper)) {
            try {
              fs.chmodSync(helper, 0o755);
            } catch {
              // node-pty reports a helper it cannot execute when the terminal is opened; nothing more to do here.
            }
          }
        }
      } catch {
        // node-pty is not installed: require() below throws the error the caller reports.
      }
    }
    cachedNodePty = require("node-pty") as NodePtyModule;
  }
  return cachedNodePty;
}

/**
 * Stops node-pty from ending processes by their PID. On Windows its `kill()` asks a helper for the processes in the console
 * of the shell. The shell is gone by then, so the helper fails, and 5 s later node-pty ends the process that has the PID of
 * the shell now: any program of the user. `taskkill` and the end of the console do this work already.
 */
function withoutLateKill(pty: IPty) {
  const agent = (pty as { _agent?: { _getConsoleProcessList?: () => Promise<number[]> } })._agent;
  if (agent?._getConsoleProcessList) agent._getConsoleProcessList = () => Promise.resolve([]);
}

const MAX_SCROLLBACK_LINES = 5000;
const MAX_BUFFER_CHARS = 512 * 1024;

type TerminalEntry = {
  info: TerminalSessionInfo;
  pty: IPty;
  buffer: string;
  seq: number;
  disposables: Array<{ dispose: () => void }>;
};

function clampDim(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function trimScrollback(text: string): string {
  let out = text.length > MAX_BUFFER_CHARS ? text.slice(-MAX_BUFFER_CHARS) : text;
  const lines = out.split("\n");
  if (lines.length > MAX_SCROLLBACK_LINES) {
    out = lines.slice(-MAX_SCROLLBACK_LINES).join("\n");
  }
  return out;
}

export class TerminalManager {
  private readonly projectId: string;
  private readonly root: string;
  private readonly sessions = new Map<string, TerminalEntry>();
  private readonly listeners = new Set<(ev: TerminalDataEvent) => void>();
  private generationCounter = 0;

  constructor(projectId: string, root: string) {
    this.projectId = projectId;
    this.root = root;
  }

  onData(fn: (ev: TerminalDataEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(entry: TerminalEntry, stream: TerminalDataEvent["stream"], data: string) {
    if (!data) return;
    entry.buffer = trimScrollback(entry.buffer + data);
    const ev: TerminalDataEvent = {
      terminalId: entry.info.terminalId,
      projectId: this.projectId,
      stream,
      data,
      seq: ++entry.seq,
      ptyGeneration: entry.info.ptyGeneration,
    };
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // A listener that throws must not stop the others or the terminal output.
      }
    }
  }

  open(opts: { cwd?: string; cols?: number; rows?: number } = {}): TerminalSessionInfo {
    const ptyMod = loadNodePty();
    const cwd = opts.cwd ? resolveWorkspaceFolder(this.root, opts.cwd) : this.root;
    const cols = clampDim(opts.cols, 100, 10, 400);
    const rows = clampDim(opts.rows, 28, 4, 200);
    const isWin = process.platform === "win32";
    const shell = isWin ? process.env.ComSpec || "cmd.exe" : process.env.SHELL || "/bin/bash";
    const args = isWin ? ["/Q", "/K", "chcp 65001 >nul"] : [];

    const env: Record<string, string | undefined> = {
      ...userEnvironment(),
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      LANG: process.env.LANG || "en_US.UTF-8",
      LC_ALL: process.env.LC_ALL || "en_US.UTF-8",
    };

    const ptyProc = ptyMod.spawn(shell, args, {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      env,
      ...(isWin ? { useConpty: true } : {}),
    });

    const terminalId = randomUUID();
    const ptyGeneration = ++this.generationCounter;
    const info: TerminalSessionInfo = {
      terminalId,
      projectId: this.projectId,
      cwd,
      shell,
      pid: ptyProc.pid || 0,
      cols,
      rows,
      ptyGeneration,
      backend: "node-pty",
      state: "running",
      exitCode: null,
    };
    const entry: TerminalEntry = { info, pty: ptyProc, buffer: "", seq: 0, disposables: [] };
    this.sessions.set(terminalId, entry);

    entry.disposables.push(
      ptyProc.onData(chunk => {
        this.emit(entry, "stdout", chunk);
      }),
    );
    entry.disposables.push(
      ptyProc.onExit(({ exitCode }) => {
        entry.info.state = "exited";
        entry.info.exitCode = exitCode;
        this.emit(entry, "system", `\r\n[process exited with code ${exitCode ?? -1}]\r\n`);
      }),
    );

    return { ...info };
  }

  list(): TerminalSessionInfo[] {
    return [...this.sessions.values()].map(s => ({ ...s.info }));
  }

  getBuffer(terminalId: string): TerminalReplay {
    const entry = this.sessions.get(terminalId);
    if (!entry) throw new ServiceError("INVALID_REQUEST", "Unknown terminal: " + terminalId);
    return {
      buffer: entry.buffer,
      seq: entry.seq,
      ptyGeneration: entry.info.ptyGeneration,
      cols: entry.info.cols,
      rows: entry.info.rows,
      isReplay: true,
    };
  }

  input(terminalId: string, data: string): { accepted: boolean } {
    const entry = this.sessions.get(terminalId);
    if (!entry) throw new ServiceError("INVALID_REQUEST", "Unknown terminal: " + terminalId);
    if (entry.info.state !== "running") {
      throw new ServiceError("INVALID_REQUEST", "Terminal is not running: " + terminalId);
    }
    // ConPTY / Unix PTY interactive Enter expects \r; normalize bare \n from programmatic senders.
    const normalized = data === "\n" ? "\r" : data.replace(/\r?\n/g, "\r");
    entry.pty.write(normalized);
    return { accepted: true };
  }

  resize(terminalId: string, cols: number, rows: number): { resized: boolean; cols: number; rows: number } {
    const entry = this.sessions.get(terminalId);
    if (!entry) {
      throw new ServiceError("INVALID_REQUEST", "Unknown terminal: " + terminalId);
    }
    const safeCols = clampDim(cols, entry.info.cols, 10, 400);
    const safeRows = clampDim(rows, entry.info.rows, 4, 200);
    if (entry.info.state === "running") {
      try {
        entry.pty.resize(safeCols, safeRows);
      } catch {
        // The pty exited between the state check and the resize; the new size is still recorded below.
      }
    }
    entry.info.cols = safeCols;
    entry.info.rows = safeRows;
    return { resized: true, cols: safeCols, rows: safeRows };
  }

  close(terminalId: string): { closed: boolean } {
    const entry = this.sessions.get(terminalId);
    if (!entry) return { closed: false };
    this.sessions.delete(terminalId);
    for (const d of entry.disposables) {
      try {
        d.dispose();
      } catch {
        // A listener that cannot be removed belongs to a pty that is being closed anyway.
      }
    }
    entry.disposables.length = 0;
    if (entry.info.state === "running") {
      const pid = entry.info.pid;
      // First, while the shell lives: taskkill finds what it has started only then, and nobody else has its PID.
      if (process.platform === "win32" && pid > 0) {
        try {
          spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
            timeout: 3000,
          });
        } catch {
          // Best effort: the process tree may already be gone, and the session is marked exited either way.
        }
      }
      try {
        withoutLateKill(entry.pty);
        entry.pty.kill();
      } catch {
        // The pty has already exited.
      }
      entry.info.state = "exited";
    }
    return { closed: true };
  }

  closeAll() {
    for (const id of [...this.sessions.keys()]) {
      this.close(id);
    }
  }
}
