// Tells whether a process that a test knows only by its ID still runs. The OS gives the ID of an ended process to a new
// one, so with the ID alone a test can fail because of another program, or end a program of the user.
import { setTimeout as pause } from "node:timers/promises";
import {
  identifyChild,
  isSameProcess,
  processStartMs,
  type ProcessIdentity,
} from "../packages/execution/src/process-identity.ts";
import { isProcessAlive } from "../packages/execution/src/index.ts";

/** `ps` on macOS gives whole seconds, and the clock that stamps a process is a few ms off on Windows. */
const TOLERANCE_MS = 1000;

export class WatchedProcess {
  readonly pid: number;
  /** When the process ran for sure: another one with its ID starts later. */
  private readonly ranAt: number;
  private readonly identity: ProcessIdentity | undefined;
  private over = false;

  constructor(pid: number, ranAt = Date.now()) {
    this.pid = pid;
    this.ranAt = ranAt;
    // Exact, but only Linux tells it at no cost.
    if (process.platform === "linux") this.identity = identifyChild(pid, ranAt);
  }

  /** On Windows and macOS this asks a system tool if the ID is in use, which takes about 0.3 s: see `ends()`. */
  get runs(): boolean {
    if (this.over || !isProcessAlive(this.pid)) this.over = true;
    else if (process.platform === "linux") this.over = !isSameProcess(this.pid, this.identity);
    else {
      const start = processStartMs(this.pid);
      // If the system does not tell the time, the process counts as running, unless it has ended meanwhile.
      this.over = start === null ? !isProcessAlive(this.pid) : start > this.ranAt + TOLERANCE_MS;
    }
    return !this.over;
  }

  /** Waits for the end, and says whether it came. */
  async ends(limitMs = 30_000): Promise<boolean> {
    const until = performance.now() + limitMs;
    // The system tool is only asked at the end of the wait.
    while (isProcessAlive(this.pid) && performance.now() < until) await pause(25);
    return !this.runs;
  }

  /** Ends the process if it still runs, and never another one. */
  kill(): void {
    if (!this.runs) return;
    try {
      process.kill(this.pid, "SIGKILL");
    } catch (error) {
      // The process can exit between the identity check and the signal.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      this.over = true;
    }
  }
}
