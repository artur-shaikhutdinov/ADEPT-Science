export type ShortcutAction =
  | "command-palette"
  | "settings"
  | "toggle-left-rail"
  | "toggle-right-rail"
  | "thread-search"
  | "new-thread"
  | "stash-draft"
  | "undo-archive"
  | "nav-back"
  | "nav-forward";

export type KeyEventLike = {
  code: string;
  key?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
};

/**
 * Matches keyboard shortcuts by physical `e.code` so EN and RU layouts behave identically.
 */
export function matchShortcut(e: KeyEventLike, isMac: boolean): ShortcutAction | null {
  const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;

  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    if (e.code === "ArrowLeft") return "nav-back";
    if (e.code === "ArrowRight") return "nav-forward";
    return null;
  }

  if (!mod || e.altKey || e.shiftKey) return null;

  switch (e.code) {
    case "KeyK":
      return "command-palette";
    case "Comma":
      return "settings";
    case "KeyB":
      return "toggle-left-rail";
    case "Backslash":
      return "toggle-right-rail";
    case "KeyF":
      return "thread-search";
    case "KeyN":
      return "new-thread";
    case "KeyS":
      return "stash-draft";
    case "KeyZ":
      return "undo-archive";
    default:
      return null;
  }
}
