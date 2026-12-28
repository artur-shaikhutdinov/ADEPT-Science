import * as fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { logFailure, type StreamTail } from "../../../packages/contracts/src/index.ts";

export type StreamChunkEvent = {
  streamId: string;
  data: string;
  offsetBytes: number;
};

type StreamEntry = {
  filePath: string;
  tail: string;
  totalBytes: number;
  writeChain: Promise<void>;
  /** The log says so once, since each later chunk may fail as well. */
  writeFailed: boolean;
  pendingNotify: string;
  notifyTimer: NodeJS.Timeout | null;
  subscribers: Set<(ev: StreamChunkEvent) => void>;
};

const MAX_CACHED_STREAMS = 64;
const MAX_TAIL_CHARS = 256 * 1024;
const COALESCE_MS = 100;

function sanitizeStreamKey(streamId: string): string {
  return streamId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128) || "stream";
}

/**
 * Out-of-journal asynchronous stream hub (T3 CommandOutputHub pattern):
 * buffers high-frequency streams on disk via async fs.promises
 * without blocking the HostServer event loop or polluting the canonical journal.
 * The host itself writes none now. The output of a terminal can hold secrets, and only the scrollback in memory keeps it; the
 * messages of an agent are in the wire log of its session. Older projects have `term-*.log` and `wire-*.log` files here.
 */
export class StreamHub {
  private readonly dir: string;
  private readonly streams = new Map<string, StreamEntry>();

  constructor(projectAdeptDir: string) {
    this.dir = path.join(projectAdeptDir, "streams");
    fs.mkdirSync(this.dir, { recursive: true });
  }

  private getOrCreate(streamId: string): StreamEntry {
    const existing = this.streams.get(streamId);
    if (existing) {
      // Touch LRU order
      this.streams.delete(streamId);
      this.streams.set(streamId, existing);
      return existing;
    }
    const filePath = path.join(this.dir, `${sanitizeStreamKey(streamId)}.log`);
    let tail = "";
    let totalBytes = 0;
    if (fs.existsSync(filePath)) {
      try {
        const stat = fs.statSync(filePath);
        totalBytes = stat.size;
        const readStart = Math.max(0, stat.size - MAX_TAIL_CHARS);
        const fd = fs.openSync(filePath, "r");
        try {
          const buf = Buffer.alloc(stat.size - readStart);
          fs.readSync(fd, buf, 0, buf.length, readStart);
          tail = buf.toString("utf8");
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // An unreadable log starts the stream without its old tail; new chunks are still appended and served.
      }
    }

    const entry: StreamEntry = {
      filePath,
      tail,
      totalBytes,
      writeChain: Promise.resolve(),
      writeFailed: false,
      pendingNotify: "",
      notifyTimer: null,
      subscribers: new Set(),
    };
    this.streams.set(streamId, entry);

    // Evict oldest inactive stream if over LRU bound
    if (this.streams.size > MAX_CACHED_STREAMS) {
      for (const [k, v] of this.streams.entries()) {
        if (k !== streamId && v.subscribers.size === 0 && !v.notifyTimer) {
          this.streams.delete(k);
          break;
        }
      }
    }
    return entry;
  }

  append(streamId: string, chunk: string): void {
    if (!chunk) return;
    const entry = this.getOrCreate(streamId);
    const bytes = Buffer.byteLength(chunk, "utf8");
    entry.totalBytes += bytes;
    entry.tail = (entry.tail + chunk).slice(-MAX_TAIL_CHARS);

    // Async serialized disk write (never blocks HostServer event loop)
    entry.writeChain = entry.writeChain
      .then(() => fsp.appendFile(entry.filePath, chunk, "utf8"))
      .catch(err => {
        if (!entry.writeFailed) logFailure("STREAM_NOT_SAVED", `${entry.filePath} lacks a part`, err);
        entry.writeFailed = true;
      });

    if (entry.subscribers.size > 0) {
      entry.pendingNotify += chunk;
      if (!entry.notifyTimer) {
        entry.notifyTimer = setTimeout(() => {
          entry.notifyTimer = null;
          const data = entry.pendingNotify;
          entry.pendingNotify = "";
          if (!data) return;
          const ev: StreamChunkEvent = { streamId, data, offsetBytes: entry.totalBytes };
          for (const fn of entry.subscribers) {
            try {
              fn(ev);
            } catch {
              // A subscriber that throws must not stop the others or the stream; it only misses this chunk.
            }
          }
        }, COALESCE_MS);
        entry.notifyTimer.unref?.();
      }
    }
  }

  readTail(streamId: string, maxChars = 64 * 1024): StreamTail {
    const entry = this.getOrCreate(streamId);
    const limit = Math.max(1024, Math.min(MAX_TAIL_CHARS, maxChars));
    return {
      streamId,
      data: entry.tail.slice(-limit),
      totalBytes: entry.totalBytes,
    };
  }

  subscribe(streamId: string, listener: (ev: StreamChunkEvent) => void): () => void {
    const entry = this.getOrCreate(streamId);
    entry.subscribers.add(listener);
    return () => {
      entry.subscribers.delete(listener);
    };
  }

  async flush(streamId?: string): Promise<void> {
    if (streamId) {
      const entry = this.streams.get(streamId);
      if (entry) await entry.writeChain;
      return;
    }
    await Promise.all([...this.streams.values()].map(e => e.writeChain));
  }

  async close(): Promise<void> {
    for (const entry of this.streams.values()) {
      if (entry.notifyTimer) {
        clearTimeout(entry.notifyTimer);
        entry.notifyTimer = null;
      }
      entry.subscribers.clear();
    }
    await this.flush();
    this.streams.clear();
  }
}
