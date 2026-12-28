import { useAppStore } from "../store/useAppStore.ts";
import type { layoutOf } from "./layout.ts";
import { loadPanelsOpen, savePanelsOpen } from "./panelsOpen.ts";
import { readSaved } from "./readSaved.ts";

const HINT_SEEN_KEY = "adept.layout.narrowHintSeen";

export type SidePanels = ReturnType<typeof createSidePanels>;

/**
 * The two side panels in a window that changes its size (UX-06). A narrow window has no room for them beside the
 * canvas, so they close and a hint says why. In a wider one they are again as the user left them, also after a restart.
 */
export function createSidePanels() {
  const { setLeftRailOpen, setRightRailOpen, setNarrowHint } = useAppStore.getState();
  let remembered = loadPanelsOpen();
  let wasNarrow = false;
  let hintSeen = readSaved(HINT_SEEN_KEY, "") !== "";

  return {
    /** Call this after each change of the layout or of a panel. */
    follow({ isNarrow, leftIsOverlay, rightIsOverlay }: ReturnType<typeof layoutOf>) {
      const { leftRailOpen: left, rightRailOpen: right, narrowHint } = useAppStore.getState();
      if (isNarrow !== wasNarrow) {
        wasNarrow = isNarrow;
        setNarrowHint(isNarrow && !hintSeen && (left || right));
        setLeftRailOpen(!isNarrow && (left || remembered.left));
        setRightRailOpen(!isNarrow && (right || remembered.right));
        return;
      }
      if (narrowHint && (left || right)) setNarrowHint(false);
      // An overlay is open for a moment only and closes by itself, so it says nothing about what the user wants.
      const next = { left: leftIsOverlay ? remembered.left : left, right: rightIsOverlay ? remembered.right : right };
      if (next.left === remembered.left && next.right === remembered.right) return;
      remembered = next;
      savePanelsOpen(next);
    },

    dismissHint() {
      hintSeen = true;
      setNarrowHint(false);
      try {
        window.localStorage.setItem(HINT_SEEN_KEY, "1");
      } catch {
        // The hint comes back in the next window.
      }
    },
  };
}
