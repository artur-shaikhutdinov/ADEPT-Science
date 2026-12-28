import { create } from "zustand";
import { openProjectId } from "./projectData.ts";

/** It shows only while this project is open, or always with null. */
type Banner = { projectId: string | null; text: string };
type Notice = Banner & {
  /** UX-01 (#80): one optional button, e.g. to open a sample that became ready in the background. */
  action?: { label: string; testId: string; run: () => void };
};

/** What the window says above everything else: one alert and one notice. */
export const useBanners = create<{
  alert: Banner | null;
  /** Alerts of projects that were not open when they came. Each waits until its project is open and has no other alert. */
  waiting: Banner[];
  notice: Notice | null;
}>(() => ({ alert: null, waiting: [], notice: null }));

const banner = (text: string, projectId: string | null = openProjectId()) => (text ? { projectId, text } : null);

const belongsTo = (b: Banner, activeProjectId: string | null) => !b.projectId || b.projectId === activeProjectId;

/** Without an alert, the first one that waits for this project takes its place. */
const orWaiting = (alert: Banner | null, waiting: Banner[], projectId: string | null) => {
  const next = alert || !projectId ? undefined : waiting.find(b => b.projectId === projectId);
  return next ? { alert: next, waiting: waiting.filter(b => b !== next) } : { alert, waiting };
};

/**
 * Without a project it belongs to the one that is open now. An empty text takes the last one away. The alert of a project
 * that is not open leaves the one on the screen.
 */
export const setAlert = (text: string, projectId?: string | null) =>
  useBanners.setState(({ waiting }) => {
    const alert = banner(text, projectId);
    const open = openProjectId();
    if (!alert || belongsTo(alert, open)) return orWaiting(alert, waiting, open);
    const known = waiting.some(b => b.projectId === alert.projectId && b.text === alert.text);
    return known ? {} : { waiting: [...waiting, alert] };
  });
export const setNotice = (text: string, projectId?: string | null, action?: Notice["action"]) => {
  const notice = banner(text, projectId);
  useBanners.setState({ notice: notice && action ? { ...notice, action } : notice });
};

/** This project is being opened: what was said about another one goes, and the alert that waits for this one comes. */
export const dropOtherBanners = (projectId: string) =>
  useBanners.setState(({ alert, waiting, notice }) => {
    const keep = <B extends Banner>(b: B | null) => (b?.projectId && b.projectId !== projectId ? null : b);
    return { ...orWaiting(keep(alert), waiting, projectId), notice: keep(notice) };
  });

export const isShown = (b: Banner | null, activeProjectId: string | null): b is Banner =>
  b !== null && belongsTo(b, activeProjectId);
