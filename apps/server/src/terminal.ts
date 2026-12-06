import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  ServiceError,
  type TerminalDataEvent,
  type TerminalSessionInfo,
} from "../../../packages/contracts/src/index.ts";

const MAX_BUFFER_CHARS = 256 * 1024;

type TerminalEntry = {
  info: TerminalSessionInfo;
  proc: ChildProcess;
  buffer: string;
  seq: number;
};

export class TerminalManager {
  private readonly projectId: string;
  private readonly root: string;
  private readonly sessions = new Map<string, TerminalEntry>();
  private readonly listeners = new Set<(ev: TerminalDataEvent) => void>();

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
    entry.buffer = (entry.buffer + data).slice(-MAX_BUFFER_CHARS);
    const ev: TerminalDataEvent = {
      terminalId: entry.info.terminalId,
      projectId: this.projectId,
      stream,
      data,
      seq: ++entry.seq,
    };
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {}
    }
  }

  open(opts: { cwd?: string; cols?: number; rows?: number } = {}): TerminalSessionInfo {
    const cwd = opts.cwd || this.root;
    const isWin = process.platform === "win32";
    const shell = isWin ? "powershell.exe" : process.env.SHELL || "/bin/sh";
    const args = isWin ? ["-NoLogo", "-NoProfile", "-NoExit", "-Command", "-"] : [];

    const proc = spawn(shell, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, TERM: "dumb" },
    });

    const terminalId = randomUUID();
    const info: TerminalSessionInfo = {
      terminalId,
      projectId: this.projectId,
      cwd,
      shell,
      pid: proc.pid || 0,
      state: "running",
      exitCode: null,
    };
    const entry: TerminalEntry = { info, proc, buffer: "", seq: 0 };
    this.sessions.set(terminalId, entry);

    proc.stdout?.setEncoding("utf8");
    proc.stderr?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk: string) => this.emit(entry, "stdout", chunk));
    proc.stderr?.on("data", (chunk: string) => this.emit(entry, "stderr", chunk));
    proc.on("exit", code => {
      entry.info.state = "exited";
      entry.info.exitCode = code;
      this.emit(entry, "system", `\n[process exited with code ${code ?? -1}]\n`);
    });
    proc.on("error", err => {
      entry.info.state = "exited";
      this.emit(entry, "stderr", `\n[terminal error: ${err.message}]\n`);
    });

    return { ...info };
  }

  list(): TerminalSessionInfo[] {
    return [...this.sessions.values()].map(s => ({ ...s.info }));
  }

  getBuffer(terminalId: string): { buffer: string; seq: number } {
    const entry = this.sessions.get(terminalId);
    if (!entry) throw new ServiceError("INVALID_REQUEST", "Unknown terminal: " + terminalId);
    return { buffer: entry.buffer, seq: entry.seq };
  }

  input(terminalId: string, data: string): { accepted: boolean } {
    const entry = this.sessions.get(terminalId);
    if (!entry) throw new ServiceError("INVALID_REQUEST", "Unknown terminal: " + terminalId);
    if (entry.info.state !== "running" || !entry.proc.stdin?.writable) {
      throw new ServiceError("INVALID_REQUEST", "Terminal is not running: " + terminalId);
    }
    entry.proc.stdin.write(data);
    return { accepted: true };
  }

  resize(terminalId: string, _cols: number, _rows: number): { resized: boolean } {
    if (!this.sessions.has(terminalId)) {
      throw new ServiceError("INVALID_REQUEST", "Unknown terminal: " + terminalId);
    }
    return { resized: true };
  }

  close(terminalId: string): { closed: boolean } {
    const entry = this.sessions.get(terminalId);
    if (!entry) return { closed: false };
    this.sessions.delete(terminalId);
    if (entry.info.state === "running" && entry.proc.pid) {
      try {
        entry.proc.stdin?.end();
      } catch {}
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/PID", String(entry.proc.pid), "/T", "/F"], { windowsHide: true });
      } else {
        try {
          entry.proc.kill("SIGTERM");
        } catch {}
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
