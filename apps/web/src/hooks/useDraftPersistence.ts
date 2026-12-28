import React from "react";
import { useAppStore } from "../store/useAppStore.ts";

export type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

const DRAFT_STORAGE_KEY = "adept.threadDrafts.v1";
const MAX_DRAFTS = 60;

export function draftEntityKey(projectId: string | null, threadId: string | null): string {
  return `${projectId || "_none"}::${threadId || "_default"}`;
}

/**
 * Pure entity-keyed draft store so text never leaks across projects or threads.
 */
export class DraftStore {
  private map = new Map<string, string>();
  private storage: StorageLike | null;

  constructor(storage?: StorageLike | null) {
    this.storage = storage ?? null;
    this.load();
  }

  private load(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(DRAFT_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, string>;
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string" && v.length > 0) {
            this.map.set(k, v);
          }
        }
      }
    } catch {
      // Nothing to restore. If the storage cannot be used at all, `flush` says so.
    }
  }

  get(projectId: string | null, threadId: string | null): string {
    return this.map.get(draftEntityKey(projectId, threadId)) ?? "";
  }

  set(projectId: string | null, threadId: string | null, value: string): void {
    const key = draftEntityKey(projectId, threadId);
    if (!value) {
      this.map.delete(key);
    } else {
      this.map.delete(key);
      this.map.set(key, value);
      while (this.map.size > MAX_DRAFTS) {
        const oldest = this.map.keys().next().value;
        if (oldest !== undefined) this.map.delete(oldest);
        else break;
      }
    }
  }

  /** Not if the draft is another text by now. */
  clear(projectId: string | null, threadId: string | null, sent: string): void {
    const key = draftEntityKey(projectId, threadId);
    if (this.map.get(key) === sent) this.map.delete(key);
  }

  /** Returns whether the drafts are saved. */
  flush(): boolean {
    if (!this.storage) return false;
    try {
      const obj: Record<string, string> = {};
      for (const [k, v] of this.map.entries()) {
        if (v.length > 0) obj[k] = v;
      }
      this.storage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }
}

export function useDraftPersistence(
  projectId: string | null,
  threadId: string | null,
  prompt: string,
  setPrompt: React.Dispatch<React.SetStateAction<string>>,
) {
  const storeRef = React.useRef<DraftStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = new DraftStore(typeof window !== "undefined" ? window.localStorage : null);
  }

  const prevKeyRef = React.useRef<string>(draftEntityKey(projectId, threadId));
  const promptRef = React.useRef<string>(prompt);
  promptRef.current = prompt;

  const flush = React.useCallback(() => useAppStore.getState().setDraftsSaved(storeRef.current!.flush()), []);

  // Flush previous entity draft and load next entity draft whenever (projectId, threadId) changes.
  React.useEffect(() => {
    const nextKey = draftEntityKey(projectId, threadId);
    if (prevKeyRef.current !== nextKey) {
      const [prevPid, prevTid] = prevKeyRef.current.split("::");
      storeRef.current!.set(
        prevPid === "_none" ? null : prevPid,
        prevTid === "_default" ? null : prevTid,
        promptRef.current,
      );
      flush();
      prevKeyRef.current = nextKey;
      const restored = storeRef.current!.get(projectId, threadId);
      setPrompt(restored);
    }
  }, [projectId, threadId, setPrompt, flush]);

  // Initial load on first mount when project/thread become available.
  const hydratedRef = React.useRef(false);
  React.useEffect(() => {
    if (!hydratedRef.current && projectId) {
      hydratedRef.current = true;
      prevKeyRef.current = draftEntityKey(projectId, threadId);
      if (!promptRef.current) {
        const restored = storeRef.current!.get(projectId, threadId);
        if (restored) setPrompt(restored);
      }
    }
  }, [projectId, threadId, setPrompt]);

  // Debounced persistence (250ms) for current entity.
  React.useEffect(() => {
    storeRef.current!.set(projectId, threadId, prompt);
    const id = window.setTimeout(flush, 250);
    return () => window.clearTimeout(id);
  }, [projectId, threadId, prompt, flush]);

  // Flush on page unload.
  React.useEffect(() => {
    const onUnload = () => {
      storeRef.current!.set(projectId, threadId, promptRef.current);
      storeRef.current!.flush();
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [projectId, threadId]);

  return {
    /** Takes a text that was sent out of the draft of its chat, whichever is open by now, unless the user has changed it. */
    clearDraft: (sentProjectId: string, sentThreadId: string | null, sent: string) => {
      storeRef.current!.clear(sentProjectId, sentThreadId, sent);
      flush();
      if (prevKeyRef.current === draftEntityKey(sentProjectId, sentThreadId))
        setPrompt(prev => (prev === sent ? "" : prev));
    },
  };
}
