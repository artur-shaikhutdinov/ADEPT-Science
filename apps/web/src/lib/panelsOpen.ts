/** Which side panels are open beside the canvas. */
export type PanelsOpen = { left: boolean; right: boolean };

const STORAGE_KEY = "adept.layout.open.v1";

/** As the user left them the last time. A panel is open unless the user has closed it. */
export function loadPanelsOpen(): PanelsOpen {
  try {
    const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<PanelsOpen> | null;
    return { left: saved?.left !== false, right: saved?.right !== false };
  } catch {
    return { left: true, right: true };
  }
}

export function savePanelsOpen(open: PanelsOpen): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(open));
  } catch {
    // The next window opens both.
  }
}
