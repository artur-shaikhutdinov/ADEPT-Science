import { create } from "zustand";
import { openProjectId } from "./projectData.ts";

/** It shows only while this project is open, or always with null. */
type Banner = { projectId: string | null; text: string };
type Notice = Banner & {
  /** UX-01 (#80): one optional button, e.g. to open a sample that became ready in the background. */
  action?: { label: string; testId: string; run: () => void };
};

/** What the window says above everything else: one alert and one notice. */
export const useBanners = create<{ alert: Banner | null; notice: Notice | null }>(() => ({
  alert: null,
  notice: null,
}));

const banner = (text: string, projectId: string | null = openProjectId()) => (text ? { projectId, text } : null);

/** Without a project it belongs to the one that is open now. An empty text takes the last one away. */
export const setAlert = (text: string, projectId?: string | null) =>
  useBanners.setState({ alert: banner(text, projectId) });
export const setNotice = (text: string, projectId?: string | null, action?: Notice["action"]) => {
  const notice = banner(text, projectId);
  useBanners.setState({ notice: notice && action ? { ...notice, action } : notice });
};

/** This project is being opened: what was said about another one goes. */
export const dropOtherBanners = (projectId: string) =>
  useBanners.setState(({ alert, notice }) => {
    const keep = <B extends Banner>(b: B | null) => (b?.projectId && b.projectId !== projectId ? null : b);
    return { alert: keep(alert), notice: keep(notice) };
  });

export const isShown = (b: Banner | null, activeProjectId: string | null): b is Banner =>
  b !== null && (!b.projectId || b.projectId === activeProjectId);
