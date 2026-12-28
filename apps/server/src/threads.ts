import * as fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { moveInvalidAside } from "./config.ts";
import { isRecord } from "../../../packages/harness/src/json-field.ts";
import type { EndedTurn, StartedTurn } from "../../../packages/harness/src/index.ts";
import { replaceFile } from "../../../packages/storage/src/index.ts";
import {
  logFailure,
  mergeThreadItems,
  sameThreadItem,
  ServiceError,
  type ChatsSaving,
  type ResearchThread,
  type ThreadMessageItem,
  type ThreadTriageBucket,
} from "../../../packages/contracts/src/index.ts";

/** A chat keeps its last messages. */
const MAX_ITEMS = 300;
const VALID_BUCKETS = new Set<ThreadTriageBucket>(["pinned", "active", "working", "settled", "archived"]);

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

/** Tells the user in the new chat why the old ones are gone. The window has the text in its language. */
function chatsLostItem(kept: string | null, file: string): ThreadMessageItem {
  return {
    id: "chats-lost",
    kind: "assistant",
    title: "The chats of this project could not be loaded",
    titleKey: "center.chatsLostTitle",
    body: kept
      ? `The file with the chats is damaged. It was kept as ${kept}.`
      : `${file} could not be read. It stays as it is, and new messages are not saved until the project is opened again.`,
    bodyKey: kept ? "center.chatsDamaged" : "center.chatsUnreadable",
    bodyParams: { file: kept ?? file },
  };
}

export class ThreadStore {
  private readonly projectId: string;
  private readonly filePath: string;
  private threads: ResearchThread[] = [];
  /** The file could not be read, so a save would overwrite chats that nobody has seen. */
  private keepFile = false;
  private failure: string | null = null;
  private readonly onSaving: (saving: ChatsSaving) => void;

  /** `onSaving` hears it when the chats cannot be saved any more, and when they can again. */
  constructor(projectId: string, adeptDir: string, onSaving: (saving: ChatsSaving) => void = () => {}) {
    this.projectId = projectId;
    this.onSaving = onSaving;
    this.filePath = path.join(adeptDir, "threads.json");
    this.load();
  }

  /** Reads the chats. If that fails, returns the message for the user. */
  private readChats(): ThreadMessageItem | null {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      logFailure("CHATS_NOT_READ", this.filePath, error);
      this.keepFile = true;
      return chatsLostItem(null, this.filePath);
    }
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed?.threads)) throw Error("It has no list of threads");
      this.threads = parsed.threads.filter(
        (t: unknown) => isRecord(t) && typeof t.threadId === "string" && typeof t.title === "string",
      );
      return null;
    } catch {
      return this.setAside();
    }
  }

  private setAside(): ThreadMessageItem {
    try {
      const kept = moveInvalidAside(this.filePath);
      logFailure("CHATS_DAMAGED", this.filePath, `kept as ${kept}`);
      return chatsLostItem(kept, this.filePath);
    } catch (error) {
      logFailure("CHATS_DAMAGED", `${this.filePath} could not be moved aside`, error);
      this.keepFile = true;
      return chatsLostItem(null, this.filePath);
    }
  }

  private load() {
    const lost = this.readChats();
    if (this.threads.length === 0) {
      const now = new Date().toISOString();
      this.threads.push({
        threadId: `thread-${randomUUID().slice(0, 10)}`,
        projectId: this.projectId,
        title: "Research Session",
        titleIsDefault: true,
        triage: "active",
        items: lost ? [lost] : [],
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      });
      this.save();
    }
  }

  private save() {
    if (this.keepFile) return;
    try {
      const { projectId, threads } = this;
      replaceFile(this.filePath, JSON.stringify({ schema: 1, projectId, threads }, null, 2));
    } catch (error) {
      // The threads stay in memory and the next change tries the save again. The log and the window say it once, not for
      // each change.
      if (this.failure !== null) return;
      logFailure("CHATS_NOT_SAVED", this.filePath, error);
      this.failure = (error as Error).message;
      this.onSaving({ notSaved: this.failure });
      return;
    }
    if (this.failure === null) return;
    this.failure = null;
    this.onSaving({ notSaved: null });
  }

  /** Why the chats cannot be saved, or null. */
  get notSaved(): string | null {
    return this.failure;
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
      delete found.titleIsDefault;
    }
    if (patch.triage && VALID_BUCKETS.has(patch.triage)) {
      found.triage = patch.triage;
      if (patch.triage !== "archived") found.archivedAt = null;
    }
    if (Array.isArray(patch.items)) {
      const items = patch.changed ? mergeThreadItems(found.items, patch.items, patch.changed) : patch.items;
      found.items = items.slice(-MAX_ITEMS);
    }
    found.updatedAt = new Date().toISOString();
    this.save();
    return { ...found, items: [...found.items] };
  }

  /**
   * Saves the message of a turn that was queued or steered, now that the agent gets it: until then it is not in the chat.
   * If the chat has a message of this turn, a window has saved it, and it stays.
   */
  saveMessage({ threadId, turnId, prompt, mode, profile, permissionMode }: StartedTurn) {
    const found = this.threads.find(t => t.threadId === threadId);
    if (!found || found.items.some(it => it.kind === "user" && it.turnId === turnId)) return;
    const title = `${mode.toUpperCase()} · ${profile.name} (${permissionMode})`;
    found.items = [...found.items, { id: `user-${turnId}`, kind: "user" as const, title, body: prompt, turnId }].slice(
      -MAX_ITEMS,
    );
    found.updatedAt = new Date().toISOString();
    this.save();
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
    const at = found.items.findIndex(it => sameThreadItem(it, answer));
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
