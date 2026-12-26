import * as fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isRecord } from "../../../packages/harness/src/json-field.ts";
import type { EndedTurn } from "../../../packages/harness/src/index.ts";
import { replaceFile } from "../../../packages/storage/src/index.ts";
import {
  ServiceError,
  type ResearchThread,
  type ThreadMessageItem,
  type ThreadTriageBucket,
} from "../../../packages/contracts/src/index.ts";

const VALID_BUCKETS = new Set<ThreadTriageBucket>(["pinned", "active", "working", "settled", "archived"]);

/** Two versions of one message. A turn has one answer, whatever the ID of its card is. */
const sameItem = (a: ThreadMessageItem, b: ThreadMessageItem) =>
  a.id === b.id || (Boolean(a.turnId) && a.turnId === b.turnId && a.kind !== "user" && b.kind !== "user");

/**
 * The saved messages with those of `sent` that its window has changed. The others in `sent` are as they were when that
 * window loaded the chat, so they never replace what is saved, and one that is missing there stays. A new message goes
 * before the next one that both lists have, else to the end.
 */
export function mergeItems(
  saved: ThreadMessageItem[],
  sent: ThreadMessageItem[],
  changed: readonly string[],
): ThreadMessageItem[] {
  const out = [...saved];
  sent.forEach((item, i) => {
    if (!isRecord(item) || !changed.includes(item.id)) return;
    const at = out.findIndex(it => sameItem(it, item));
    if (at >= 0) {
      out[at] = item;
      return;
    }
    const next = sent.slice(i + 1).find(later => out.some(it => it.id === later.id));
    out.splice(next ? out.findIndex(it => it.id === next.id) : out.length, 0, item);
  });
  return out;
}

/** The card for the answer of a turn, as the window makes it from the same result. */
function answerItem({ profile, mode, startedAt, result }: EndedTurn, prompt: string): ThreadMessageItem {
  const { turnId, outcome, text, textStart, error, errorCode, requestedModel, resolvedModel, proposedPlan } = result;
  const model = resolvedModel || requestedModel;
  return {
    id: proposedPlan ? `plan-${proposedPlan.planId}` : `turn-${turnId}`,
    kind: proposedPlan ? "plan" : "assistant",
    title: proposedPlan?.title ?? (model ? `${profile.name} · ${model}` : profile.name),
    body: text,
    ...(textStart ? { missingChars: textStart } : {}),
    status: outcome === "completed" ? "done" : outcome === "cancelled" ? "cancelled" : "error",
    startedAt,
    elapsedMs: Date.now() - startedAt,
    turnId,
    ...(model
      ? {
          modelProvenance: {
            requestedModel,
            resolvedModel,
            verified: Boolean(result.modelSelectionVerified),
            ...(result.modelVerificationReason ? { warning: result.modelVerificationReason } : {}),
          },
        }
      : {}),
    ...(proposedPlan ? { plan: proposedPlan } : {}),
    ...(error ? { errorMessage: error } : {}),
    ...(errorCode ? { errorCode } : {}),
    retryContext: { prompt, mode },
  };
}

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

  /**
   * `items` with `changed`, the IDs of the messages that are new or different, changes only these. Without it, as older
   * clients send it, `items` replaces all messages.
   */
  update(
    threadId: string,
    patch: { title?: string; triage?: ThreadTriageBucket; items?: ThreadMessageItem[]; changed?: string[] },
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
      const items = patch.changed ? mergeItems(found.items, patch.items, patch.changed) : patch.items;
      found.items = items.slice(-300);
    }
    found.updatedAt = new Date().toISOString();
    this.save();
    return { ...found, items: [...found.items] };
  }

  /**
   * Saves the answer of a turn under the message that began it, for a window that was closed or loaded again meanwhile. The
   * window that still waits for the answer saves it once more, with what only it knows. Without such a message, for a turn
   * of another client, nothing is saved.
   */
  saveAnswer(turn: EndedTurn) {
    const found = this.threads.find(t => t.threadId === turn.threadId);
    const asked = found?.items.findIndex(it => it.kind === "user" && it.turnId === turn.result.turnId) ?? -1;
    if (!found || asked < 0) return;
    const answer = answerItem(turn, found.items[asked].body);
    const at = found.items.findIndex(it => sameItem(it, answer));
    if (at >= 0) found.items[at] = answer;
    else found.items.splice(asked + 1, 0, answer);
    found.updatedAt = new Date().toISOString();
    this.save();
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
