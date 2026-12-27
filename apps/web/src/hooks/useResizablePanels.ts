import React from "react";

export type PanelSizes = {
  left: number;
  right: number;
  bottom: number;
};

export const PANEL_LIMITS = {
  left: { min: 180, max: 400, default: 248 },
  right: { min: 300, max: 680, default: 420 },
  bottom: { min: 140, max: 520, default: 240 },
  minCenterWidth: 560,
} as const;

const STORAGE_KEY = "adept.layout.sizes.v1";

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(v)));
}

/**
 * Pure clamping function guaranteeing panel bounds and Center >= 560px at >= 1280px viewports.
 */
export function clampPanelSizes(
  raw: PanelSizes,
  viewportWidth: number,
  viewportHeight: number,
  flags: { leftOpen: boolean; rightOpen: boolean },
): PanelSizes {
  let left = clamp(raw.left, PANEL_LIMITS.left.min, PANEL_LIMITS.left.max);
  let right = clamp(raw.right, PANEL_LIMITS.right.min, PANEL_LIMITS.right.max);
  const maxBottom = Math.min(PANEL_LIMITS.bottom.max, Math.max(PANEL_LIMITS.bottom.min, viewportHeight - 220));
  const bottom = clamp(raw.bottom, PANEL_LIMITS.bottom.min, maxBottom);

  if (viewportWidth >= 1280) {
    const activeLeft = flags.leftOpen ? left : 0;
    const activeRight = flags.rightOpen ? right : 0;
    const maxCombined = Math.max(0, viewportWidth - PANEL_LIMITS.minCenterWidth);
    if (activeLeft + activeRight > maxCombined) {
      if (flags.rightOpen && flags.leftOpen) {
        const excess = activeLeft + activeRight - maxCombined;
        const shrinkRight = Math.min(right - PANEL_LIMITS.right.min, excess);
        right -= shrinkRight;
        const remaining = excess - shrinkRight;
        if (remaining > 0) {
          left = Math.max(PANEL_LIMITS.left.min, left - remaining);
        }
      } else if (flags.rightOpen) {
        right = Math.max(PANEL_LIMITS.right.min, Math.min(right, maxCombined));
      } else if (flags.leftOpen) {
        left = Math.max(PANEL_LIMITS.left.min, Math.min(left, maxCombined));
      }
    }
  } else if (viewportWidth >= 1000 && flags.rightOpen) {
    const maxRight = Math.max(PANEL_LIMITS.right.min, viewportWidth - 460);
    right = Math.min(right, maxRight);
  }

  return { left, right, bottom };
}

function loadSavedSizes(): PanelSizes {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<PanelSizes>;
      return {
        left: typeof p.left === "number" ? p.left : PANEL_LIMITS.left.default,
        right: typeof p.right === "number" ? p.right : PANEL_LIMITS.right.default,
        bottom: typeof p.bottom === "number" ? p.bottom : PANEL_LIMITS.bottom.default,
      };
    }
  } catch {
    // The usual sizes, then.
  }
  return {
    left: PANEL_LIMITS.left.default,
    right: PANEL_LIMITS.right.default,
    bottom: PANEL_LIMITS.bottom.default,
  };
}

function saveSizes(s: PanelSizes): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    // The sizes last as long as the window.
  }
}

export function useResizablePanels(
  viewportWidth: number,
  viewportHeight: number,
  leftOpen: boolean,
  rightOpen: boolean,
) {
  const [rawSizes, setRawSizes] = React.useState<PanelSizes>(loadSavedSizes);
  const [dragging, setDragging] = React.useState<"left" | "right" | "bottom" | null>(null);

  const sizes = React.useMemo(
    () => clampPanelSizes(rawSizes, viewportWidth, viewportHeight, { leftOpen, rightOpen }),
    [rawSizes, viewportWidth, viewportHeight, leftOpen, rightOpen],
  );

  const updateAndSave = React.useCallback(
    (updater: (prev: PanelSizes) => PanelSizes) => {
      setRawSizes(prev => {
        const next = clampPanelSizes(updater(prev), viewportWidth, viewportHeight, { leftOpen, rightOpen });
        saveSizes(next);
        return next;
      });
    },
    [viewportWidth, viewportHeight, leftOpen, rightOpen],
  );

  const startDrag = React.useCallback(
    (panel: "left" | "right" | "bottom", e: React.MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startY = e.clientY;
      const origin = { ...sizes };
      setDragging(panel);

      const onMove = (ev: MouseEvent) => {
        if (panel === "left") {
          const dx = ev.clientX - startX;
          updateAndSave(prev => ({ ...prev, left: origin.left + dx }));
        } else if (panel === "right") {
          const dx = startX - ev.clientX;
          updateAndSave(prev => ({ ...prev, right: origin.right + dx }));
        } else {
          const dy = startY - ev.clientY;
          updateAndSave(prev => ({ ...prev, bottom: origin.bottom + dy }));
        }
      };

      const onUp = () => {
        setDragging(null);
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [sizes, updateAndSave],
  );

  const nudge = React.useCallback(
    (panel: "left" | "right" | "bottom", delta: number) => {
      updateAndSave(prev => ({ ...prev, [panel]: prev[panel] + delta }));
    },
    [updateAndSave],
  );

  const resetPanel = React.useCallback(
    (panel: "left" | "right" | "bottom") => {
      updateAndSave(prev => ({ ...prev, [panel]: PANEL_LIMITS[panel].default }));
    },
    [updateAndSave],
  );

  const resetAllPanels = React.useCallback(() => {
    const def: PanelSizes = {
      left: PANEL_LIMITS.left.default,
      right: PANEL_LIMITS.right.default,
      bottom: PANEL_LIMITS.bottom.default,
    };
    setRawSizes(def);
    saveSizes(def);
  }, []);

  return { sizes, dragging, startDrag, nudge, resetPanel, resetAllPanels };
}
