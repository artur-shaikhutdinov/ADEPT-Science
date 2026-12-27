import React from "react";
import type { ThreadTriageBucket } from "../../../../packages/contracts/src/browser.ts";
import { quiet } from "../lib/dispatcher.ts";
import { matchShortcut } from "../lib/shortcuts.ts";
import type { WindowCommands } from "../lib/windowCommands.ts";
import { createChat } from "../store/projectCommands.ts";
import { openProjectId } from "../store/projectData.ts";
import { useAppStore } from "../store/useAppStore.ts";

const { setDrawerOpen, setLeftRailOpen, setPaletteOpen, setRightRailOpen, setThreadSearchOpen, setViewMode } =
  useAppStore.getState();

/** Global keyboard shortcuts using physical e.code (works identically in EN and RU layouts) */
export function useShortcuts({ chats, dispatch, navigation, t }: WindowCommands) {
  React.useEffect(() => {
    const isMac = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");
    const onKey = (e: KeyboardEvent) => {
      const action = matchShortcut(e, isMac);
      const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (action === "command-palette") {
        e.preventDefault();
        setPaletteOpen(v => !v);
        return;
      }
      if (action === "settings") {
        e.preventDefault();
        setViewMode(useAppStore.getState().viewMode === "settings" ? "workspace" : "settings");
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && e.code === "KeyJ") {
        e.preventDefault();
        setDrawerOpen(v => !v);
        return;
      }
      if (action === "toggle-left-rail") {
        e.preventDefault();
        setLeftRailOpen(v => !v);
        return;
      }
      if (action === "toggle-right-rail") {
        e.preventDefault();
        setRightRailOpen(v => !v);
        return;
      }
      if (action === "thread-search") {
        e.preventDefault();
        setThreadSearchOpen(v => !v);
        return;
      }
      if (action === "new-thread") {
        e.preventDefault();
        void dispatch(command => createChat(command, t("threads.new")), quiet);
        return;
      }
      if (action === "undo-archive") {
        const pid = openProjectId();
        const undo = pid ? useAppStore.getState().getSlice(pid).undoArchived : null;
        if (pid && undo && !["INPUT", "TEXTAREA"].includes((document.activeElement as HTMLElement)?.tagName || "")) {
          e.preventDefault();
          void chats.restore(pid, undo);
        }
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          navigation.back();
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          navigation.forward();
          return;
        }
      }
      if (!mod && !e.altKey) {
        const tag = (document.activeElement as HTMLElement)?.tagName || "";
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        const pid = openProjectId();
        if (!pid) return;
        const slice = useAppStore.getState().getSlice(pid);
        if (slice.threads.length === 0) return;
        const idx = Math.max(
          0,
          slice.threads.findIndex(th => th.threadId === slice.activeThreadId),
        );
        if (e.code === "KeyJ" || e.code === "KeyK") {
          const nextIdx =
            e.code === "KeyJ"
              ? (idx + 1) % slice.threads.length
              : (idx - 1 + slice.threads.length) % slice.threads.length;
          const nextTh = slice.threads[nextIdx];
          if (nextTh) useAppStore.getState().setActiveThreadId(pid, nextTh.threadId);
        } else if (e.code === "Digit1" || e.code === "Digit2" || e.code === "Digit3") {
          const curTh = slice.threads[idx];
          const targetBucket: ThreadTriageBucket =
            e.code === "Digit1" ? "pinned" : e.code === "Digit2" ? "active" : "settled";
          if (curTh) {
            void dispatch(command => chats.move(command, curTh.threadId, targetBucket, curTh.threadId), quiet);
          }
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [chats, dispatch, navigation, t]);
}
