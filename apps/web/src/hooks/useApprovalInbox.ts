import React from "react";
import type { InboxItem } from "../../../../packages/contracts/src/browser.ts";
import type { Locale } from "../i18n/index.ts";
import {
  approvalNotice,
  ApprovalWatch,
  waitingApprovals,
  windowTitle,
  type ApprovalTarget,
} from "../lib/approvalNotice.ts";
import { useTranslate } from "./useTranslate.ts";

/** Requests that come this close together share one notification; one the host answers itself is gone by then. */
const GATHER_MS = 500;

/**
 * Needs You items, and what of them is visible outside the window (#111): the number of waiting approvals in the title,
 * and in the desktop app an OS notification for a new one while the window is not in front.
 */
export function useApprovalInbox(opts: {
  locale: Locale;
  projects: Array<{ projectId: string; root: string }>;
  open: (target: ApprovalTarget) => void;
}) {
  const [inbox, setItems] = React.useState<InboxItem[]>([]);
  const t = useTranslate(opts.locale);
  const latest = React.useRef(opts);
  latest.current = opts;
  const [watch] = React.useState(() => new ApprovalWatch());
  const timer = React.useRef<number | null>(null);

  const waiting = waitingApprovals(inbox).length;
  React.useEffect(() => {
    document.title = windowTitle(t, waiting);
  }, [t, waiting, opts.locale]);

  React.useEffect(() => window.adeptDesktop?.onApprovalOpen?.(target => latest.current.open(target)), []);

  const setInbox = React.useCallback(
    (items: InboxItem[]) => {
      setItems(items);
      if (!watch.receive(items, Date.now()) || timer.current !== null) return;
      timer.current = window.setTimeout(() => {
        timer.current = null;
        const notice = approvalNotice(t, watch.take(document.hasFocus()), latest.current.projects);
        // Without an answer from the system nothing is lost: the title and Needs You show the same approvals.
        if (notice) void window.adeptDesktop?.approvalNotice?.(notice).catch(() => {});
      }, GATHER_MS);
    },
    [t, watch],
  );
  /** Brings the approval in the chat into view, after a chat that is just being opened is on the screen. */
  const [reveal, setReveal] = React.useState(0);
  React.useEffect(() => {
    if (!reveal) return;
    const frame = requestAnimationFrame(() =>
      document.querySelector('[data-testid="inline-approval"]')?.scrollIntoView({ block: "nearest" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [reveal]);
  const revealApproval = React.useCallback(() => setReveal(n => n + 1), []);

  const inboxLost = React.useCallback(() => watch.reset(), [watch]);

  return { inbox, setInbox, inboxLost, waiting, revealApproval };
}
