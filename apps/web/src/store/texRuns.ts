import { create } from "zustand";
import { startTexRun } from "../lib/texRun.ts";

type TexRun = {
  manuscriptId: string;
  /** What makes the PDF: the preview, or the export of the draft or of the final version. */
  for: "preview" | "draft" | "final";
  cancel: () => Promise<void>;
};

/**
 * The PDFs that this window makes now, by project: the host has one TeX run for each. They are not in the view of the
 * manuscript, since that goes when another tab is chosen, and the run does not.
 */
export const useTexRuns = create<Record<string, TexRun>>(() => ({}));

/** As `startTexRun`. The run is in the store until it ends. */
export function runTex<T>(
  projectId: string,
  what: Omit<TexRun, "cancel">,
  ...how: Parameters<typeof startTexRun<T>>
): Promise<T> {
  const { result, cancel } = startTexRun<T>(...how);
  const run = { ...what, cancel };
  useTexRuns.setState({ [projectId]: run });
  return result.finally(() => {
    const { [projectId]: shown, ...others } = useTexRuns.getState();
    if (shown === run) useTexRuns.setState(others, true);
  });
}
