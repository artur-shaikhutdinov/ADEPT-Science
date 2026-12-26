import * as fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isRecord } from "../../../packages/harness/src/json-field.ts";
import { replaceFile } from "../../../packages/storage/src/index.ts";
import {
  ServiceError,
  type ResearchThread,
  type ThreadMessageItem,
  type ThreadTriageBucket,
} from "../../../packages/contracts/src/index.ts";

const VALID_BUCKETS = new Set<ThreadTriageBucket>(["pinned", "active", "working", "settled", "archived"]);

export class ThreadStore {
  private readonly projectId: string;
  private readonly filePath: string;
  private threads: ResearchThread[] = [];

  constructor(projectId: string, adeptDir: string) {
    this.projectId = projectId;
    this.filePath = path.join(adeptDir, "threads.json");
    this.load();
  }

  private load() {
    if (fs.existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
        if (Array.isArray(parsed?.threads)) {
          this.threads = parsed.threads.filter(
            (t: unknown) => isRecord(t) && typeof t.threadId === "string" && typeof t.title === "string",
          );
        }
      } catch {
        this.threads = [];
      }
    }
    if (this.threads.length === 0) {
      const now = new Date().toISOString();
      this.threads.push({
        threadId: `thread-${randomUUID().slice(0, 10)}`,
        projectId: this.projectId,
        title: "Research Session",
        triage: "active",
        items: [],
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      });
      this.save();
    }
  }

  private save() {
    try {
      const { projectId, threads } = this;
      replaceFile(this.filePath, JSON.stringify({ schema: 1, projectId, threads }, null, 2));
    } catch {
      // Best effort: the threads stay in memory and the next change tries the save again.
    }
  }

  list(includeArchived = false): ResearchThread[] {
    return this.threads
      .filter(t => includeArchived || t.triage !== "archived")
      .map(t => ({ ...t, items: [...t.items] }));
  }

  history(threadId: string): ResearchThread {
    const found = this.threads.find(t => t.threadId === threadId);
    if (!found) throw new ServiceError("INVALID_REQUEST", "Unknown threadId: " + threadId);
    return { ...found, items: [...found.items] };
  }

  create(opts: { title?: string; triage?: ThreadTriageBucket } = {}): ResearchThread {
    const now = new Date().toISOString();
    const triage: ThreadTriageBucket = opts.triage && VALID_BUCKETS.has(opts.triage) ? opts.triage : "active";
    const thread: ResearchThread = {
      threadId: `thread-${randomUUID().slice(0, 10)}`,
      projectId: this.projectId,
      title: (opts.title || "New Research Thread").trim().slice(0, 140),
      triage,
      items: [],
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
    };
    this.threads.unshift(thread);
    this.save();
    return { ...thread, items: [] };
  }

  update(
    threadId: string,
    patch: { title?: string; triage?: ThreadTriageBucket; items?: ThreadMessageItem[] },
  ): ResearchThread {
    const found = this.threads.find(t => t.threadId === threadId);
    if (!found) throw new ServiceError("INVALID_REQUEST", "Unknown threadId: " + threadId);
    if (typeof patch.title === "string" && patch.title.trim()) {
      found.title = patch.title.trim().slice(0, 140);
    }
    if (patch.triage && VALID_BUCKETS.has(patch.triage)) {
      found.triage = patch.triage;
      if (patch.triage !== "archived") found.archivedAt = null;
    }
    if (Array.isArray(patch.items)) {
      found.items = patch.items.slice(-300);
    }
    found.updatedAt = new Date().toISOString();
    this.save();
    return { ...found, items: [...found.items] };
  }

  archive(threadId: string): ResearchThread {
    const found = this.threads.find(t => t.threadId === threadId);
    if (!found) throw new ServiceError("INVALID_REQUEST", "Unknown threadId: " + threadId);
    found.triage = "archived";
    found.archivedAt = new Date().toISOString();
    found.updatedAt = found.archivedAt;
    this.save();
    return { ...found, items: [...found.items] };
  }

  /** An unknown bucket counts as none, as in `create`. */
  restore(threadId: string, triage?: ThreadTriageBucket): ResearchThread {
    const found = this.threads.find(t => t.threadId === threadId);
    if (!found) throw new ServiceError("INVALID_REQUEST", "Unknown threadId: " + threadId);
    found.triage = triage && triage !== "archived" && VALID_BUCKETS.has(triage) ? triage : "active";
    found.archivedAt = null;
    found.updatedAt = new Date().toISOString();
    this.save();
    return { ...found, items: [...found.items] };
  }
}
