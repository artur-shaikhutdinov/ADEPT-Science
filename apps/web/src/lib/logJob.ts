import type { LogJob } from "../../../../packages/contracts/src/index.ts";
import type { WsTransportClient } from "../transport/client.ts";

/** The log benchmark of a project as the window shows it. */
export type LogState = {
  /** How many lines the window has read. */
  count: number;
  /** The last of them. */
  tail: string[];
  job: LogJob | null;
};

export const NO_LOG: LogState = { count: 0, tail: [], job: null };

const POLL_MS = 250;
const PAGE_LINES = 5000;
const TAIL_LINES = 200;

const isActive = (job: LogJob | null) => job?.state === "running" || job?.state === "cancelling";

/** Reads the log benchmark of one project until its job has ended or `stop()`. After that it shows nothing any more. */
export class LogJobReader {
  private readonly client: Pick<WsTransportClient, "request">;
  private readonly meta: { projectId: string };
  private readonly show: (state: LogState) => void;
  private state = NO_LOG;
  private starts = 0;
  private following = false;
  private stopped = false;

  constructor(client: Pick<WsTransportClient, "request">, projectId: string, show: (state: LogState) => void) {
    this.client = client;
    this.meta = { projectId };
    this.show = show;
  }

  /** Starts a job. Fails if one is running. */
  async start(): Promise<void> {
    const job = await this.client.request("jobs.load", { count: 100000, delay: 10 }, this.meta);
    this.starts++;
    this.set({ ...NO_LOG, job });
    void this.follow();
  }

  /** Ends the job with all its processes. */
  async cancel(): Promise<void> {
    const { job } = this.state;
    if (!job) return;
    await this.client.request("jobs.cancel", { jobId: job.id }, this.meta);
    void this.follow();
  }

  /**
   * Shows the last job of the project, whoever started it, and goes on until it has ended. It never fails: without a
   * connection it ends, and the window calls it again when there is one.
   */
  async follow(): Promise<void> {
    if (this.following) return;
    this.following = true;
    try {
      do {
        const { starts } = this;
        const job = await this.client.request("jobs.status", {}, this.meta);
        // The answer may be from before the start of the job on the screen.
        if (starts !== this.starts) continue;
        if (!job) break;
        // The state was asked for before the lines, so an ended job has no more of them after these.
        await this.readLines(job, starts);
        if (isActive(this.state.job)) await new Promise(resolve => setTimeout(resolve, POLL_MS));
      } while (!this.stopped && isActive(this.state.job));
    } catch {
      // What was read stays, and the next call goes on from there.
    } finally {
      this.following = false;
    }
  }

  stop() {
    this.stopped = true;
  }

  /** The user can start the next job while the last pages of this one are read: then they are left out. */
  private async readLines(job: LogJob, starts: number) {
    let { count, tail } = job.id === this.state.job?.id ? this.state : NO_LOG;
    for (let more = true; more && !this.stopped;) {
      const page = await this.client.request(
        "jobs.lines",
        { jobId: job.id, from: count, limit: PAGE_LINES },
        this.meta,
      );
      if (starts !== this.starts) return;
      count = page.next;
      tail = [...tail, ...page.lines].slice(-TAIL_LINES);
      more = page.next < page.total && page.lines.length > 0;
      this.set({ count, tail, job });
    }
  }

  private set(state: LogState) {
    if (this.stopped) return;
    this.state = state;
    this.show(state);
  }
}
