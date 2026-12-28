import React from "react";

export const LAYER_PRIORITY = {
  DRAWER: 10,
  SETTINGS: 20,
  OVERLAY_PANE: 25,
  /** A question inside a pane. */
  CONFIRM: 28,
  SEARCH: 30,
  OVERLAY_DRAWER: 35,
  MODAL: 40,
  POPOVER: 50,
} as const;

export type LayerEntry = {
  id: string;
  priority: number;
  /** Returns false if this Escape is not for the layer: the next one below gets it then. */
  onEscape: () => boolean | void;
  focusOrigin?: (() => void) | null;
};

/**
 * Pure, framework-agnostic layer stack manager for capture-phase Escape handling
 * and deterministic focus-origin restoration.
 */
export class LayerStackManager {
  private entries: Array<LayerEntry & { order: number }> = [];
  private seq = 0;

  push(entry: LayerEntry): void {
    this.remove(entry.id, false);
    this.entries.push({ ...entry, order: ++this.seq });
    this.entries.sort((a, b) => a.priority - b.priority || a.order - b.order);
  }

  remove(id: string, restoreFocus = true): boolean {
    const idx = this.entries.findIndex(e => e.id === id);
    if (idx === -1) return false;
    const [removed] = this.entries.splice(idx, 1);
    if (restoreFocus && removed.focusOrigin && this.entries.length === 0) {
      removed.focusOrigin();
    }
    return true;
  }

  top(): LayerEntry | null {
    return this.entries.length > 0 ? this.entries[this.entries.length - 1] : null;
  }

  size(): number {
    return this.entries.length;
  }

  /**
   * Dispatches Escape to the highest-priority (and most recently opened) layer that takes it.
   * Returns true if a layer handled Escape.
   */
  handleEscape(): boolean {
    return this.entries.toReversed().some(layer => layer.onEscape() !== false);
  }
}

const LayerStackContext = React.createContext<LayerStackManager | null>(null);

export function LayerStackProvider({ children }: { children: React.ReactNode }) {
  const managerRef = React.useRef<LayerStackManager | null>(null);
  if (!managerRef.current) {
    managerRef.current = new LayerStackManager();
  }

  React.useEffect(() => {
    const mgr = managerRef.current!;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (mgr.size() === 0) return;
      const handled = mgr.handleEscape();
      if (handled) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  return React.createElement(LayerStackContext.Provider, { value: managerRef.current }, children);
}

export function useLayer(options: {
  id: string;
  active: boolean;
  priority: number;
  onEscape: () => boolean | void;
  restoreFocus?: boolean;
}) {
  const mgr = React.useContext(LayerStackContext);
  const onEscapeRef = React.useRef(options.onEscape);
  onEscapeRef.current = options.onEscape;

  const focusOriginRef = React.useRef<HTMLElement | null>(null);

  React.useEffect(() => {
    if (!mgr) return;
    if (options.active) {
      if (options.restoreFocus !== false && typeof document !== "undefined") {
        const activeEl = document.activeElement;
        focusOriginRef.current = activeEl instanceof HTMLElement ? activeEl : null;
      }
      mgr.push({
        id: options.id,
        priority: options.priority,
        onEscape: () => onEscapeRef.current(),
        focusOrigin:
          options.restoreFocus !== false
            ? () => {
                const el = focusOriginRef.current;
                focusOriginRef.current = null;
                if (el && el.isConnected) {
                  setTimeout(() => el.focus?.(), 0);
                }
              }
            : null,
      });
      return () => {
        mgr.remove(options.id, options.restoreFocus !== false);
      };
    } else {
      mgr.remove(options.id, options.restoreFocus !== false);
    }
  }, [mgr, options.id, options.active, options.priority, options.restoreFocus]);
}
