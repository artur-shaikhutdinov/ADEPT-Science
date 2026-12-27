import type { ExecRunLogs, LogStreamName, ProjectSummary } from "../../../../packages/contracts/src/index.ts";
import type { WsTransportClient } from "../transport/client.ts";
import { logError } from "./logError.ts";

/** What a script run wrote to one of its streams. */
export type RunOutput = {
  attemptId: string;
  stream: LogStreamName;
  text: string;
  /** The beginning is left out. */
  cut: boolean;
};

export type ScriptRun = { attemptId: string; ended: boolean };

/** The runs of a project that had a sandbox, the oldest first. Results of other kinds have no output. */
export function scriptRuns(summary: ProjectSummary): ScriptRun[] {
  return summary.attempts.filter(a => a.snapshot).map(a => ({ attemptId: a.id, ended: a.execution !== "incomplete" }));
}

const POLL_MS = 500;
const MAX_RUNS = 5;
/** Per stream: in bytes for what is read, in characters for what is kept. */
const MAX_OUTPUT = 32 * 1024;
const STREAMS: LogStreamName[] = ["stdout", "stderr"];
/** What the host sends for bytes that are no whole character. */
const BROKEN = "\uFFFD";

type Section = RunOutput & { offset: number; done: boolean };

/**
 * Reads the output of the last script runs of one project, and goes on while one of them is active. Each stream has a
 * position of its own, so nothing comes twice, whatever happens to the connection. After `stop()` it shows nothing.
 */
export class RunOutputReader {
  private readonly client: Pick<WsTransportClient, "request">;
  private readonly meta: { projectId: string };
  private readonly show: (outputs: RunOutput[]) => void;
  private readonly sections = new Map<string, Section>();
  private runs: ScriptRun[] = [];
  private reading = false;
  private again = false;
  private paused = false;
  private stopped = false;
  private lastError = "";

  constructor(client: Pick<WsTransportClient, "request">, projectId: string, show: (outputs: RunOutput[]) => void) {
    this.client = client;
    this.meta = { projectId };
    this.show = show;
  }

  /** Call this with each new state of the project. An active run is never left out for one that has ended. */
  follow(runs: ScriptRun[]) {
    const kept = [...runs.filter(run => run.ended), ...runs.filter(run => !run.ended)].slice(-MAX_RUNS);
    this.runs = runs.filter(run => kept.includes(run));
    const shown = new Set(this.runs.map(run => run.attemptId));
    for (const [key, { attemptId }] of this.sections) if (!shown.has(attemptId)) this.sections.delete(key);
    this.paused = false;
    this.again = true;
    if (!this.reading) void this.read();
  }

  /** While nobody sees the output. The next `follow()` goes on from the same position. */
  pause() {
    this.paused = true;
  }

  stop() {
    this.stopped = true;
  }

  private async read() {
    this.reading = true;
    while (!this.stopped && !this.paused && (this.again || this.runs.some(run => !run.ended))) {
      this.again = false;
      for (const run of this.runs) {
        // A run that cannot be read must not hide the others. The next round or the next state tries again.
        for (const stream of STREAMS) await this.readStream(run, stream).catch(this.noteError);
      }
      if (!this.again) await new Promise(resolve => setTimeout(resolve, POLL_MS));
    }
    this.reading = false;
  }

  /** An active run is read twice a second, so the same error is not logged each time. */
  private readonly noteError = (error: unknown) => {
    const text = String(error);
    if (text !== this.lastError) logError("The output of a run was not read", error);
    this.lastError = text;
  };

  private async readStream(run: ScriptRun, stream: LogStreamName) {
    const { attemptId } = run;
    const key = JSON.stringify([attemptId, stream]);
    const section = this.sections.get(key) ?? { attemptId, stream, text: "", cut: false, offset: 0, done: false };
    this.sections.set(key, section);
    if (section.done) return;
    // Up to where the output ends now: a run that writes all the time must not keep the others waiting.
    let end = Infinity;
    while (section.offset < end && !this.stopped) {
      const page = await this.readPage(run, stream, section.offset);
      if (!page || this.stopped) return;
      end = Math.min(end, page.totalBytes);
      if (page.totalBytes - page.nextOffset > MAX_OUTPUT) {
        Object.assign(section, { offset: page.totalBytes - MAX_OUTPUT, text: "", cut: true });
        continue;
      }
      // After a jump the page can start inside a character.
      const text = section.cut && !section.text ? page.text.replace(/^\uFFFD{1,3}/, "") : page.text;
      section.offset = page.nextOffset;
      section.text += text;
      if (section.text.length > MAX_OUTPUT) {
        section.text = section.text.slice(-MAX_OUTPUT).replace(/^[\uDC00-\uDFFF]/, "");
        section.cut = true;
      }
      if (text) this.show(this.outputs());
    }
    section.done = run.ended;
  }

  /**
   * The next page, or null if there is only the beginning of a character so far. The host cuts by bytes, so the last
   * character of a page can be broken: then the page is asked for again without it.
   */
  private async readPage(run: ScriptRun, stream: LogStreamName, byteOffset: number): Promise<ExecRunLogs | null> {
    const ask = (maxBytes: number) =>
      this.client.request("exec.run.logs", { attemptId: run.attemptId, stream, byteOffset, maxBytes }, this.meta);
    const page = await ask(MAX_OUTPUT);
    const complete = run.ended && page.nextOffset >= page.totalBytes;
    if (complete || !page.text.endsWith(BROKEN)) return page;
    const length = page.nextOffset - byteOffset;
    for (let less = 1; less <= 3 && less < length; less++) {
      const shorter = await ask(length - less);
      if (!shorter.text.endsWith(BROKEN)) return shorter;
    }
    // Longer than a character: these bytes are no text at all.
    return length > 3 ? page : null;
  }

  private outputs(): RunOutput[] {
    return this.runs.flatMap(({ attemptId }) =>
      STREAMS.flatMap(stream => {
        const section = this.sections.get(JSON.stringify([attemptId, stream]));
        return section?.text ? [{ attemptId, stream, text: section.text, cut: section.cut }] : [];
      }),
    );
  }
}
