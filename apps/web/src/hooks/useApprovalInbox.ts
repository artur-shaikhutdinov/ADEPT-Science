import React from "react";
import type { InboxItem } from "../../../../packages/contracts/src/browser.ts";
import type { Locale } from "../i18n/index.ts";
import {
  approvalNotices,
  ApprovalWatch,
  waitingApprovals,
  windowTitle,
  type ApprovalClick,
  type ApprovalTarget,
} from "../lib/approvalNotice.ts";
import { useTranslate } from "./useTranslate.ts";

/** Requests that come this close together count as one group; one that the host answers itself is gone by then. */
const GATHER_MS = 500;
/** "off" if the user wants no notifications on this computer. */
const NOTICES_KEY = "adept.approvalNotices";

function noticesWanted(): boolean {
  try {
    return window.localStorage.getItem(NOTICES_KEY) !== "off";
  } catch {
    return true;
  }
}

/**
 * Needs You items, and what of them is visible outside the window (#111): the number of waiting approvals in the title,
 * and in the desktop app an OS notification for a new one while the window is not in front. A decision made in a
 * notification comes back here, to be sent like one made in the window.
 */
export function useApprovalInbox(opts: {
  locale: Locale;
  projects: Array<{ projectId: string; root: string }>;
  open: (target: ApprovalTarget) => void;
  decide: (click: ApprovalClick) => void;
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
  React.useEffect(() => window.adeptDesktop?.onApprovalDecide?.(click => latest.current.decide(click)), []);

  const locked = React.useRef(false);
  const [on, setOn] = React.useState(noticesWanted);
  const wanted = React.useRef(on);
  const tell = React.useCallback(() => {
    if (timer.current !== null) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      const items = watch.take(!wanted.current || (document.hasFocus() && !locked.current));
      const notices = approvalNotices(t, items, watch.waitingTold(), latest.current.projects);
      // Without an answer from the system nothing is lost: the title and Needs You show the same approvals.
      if (notices) void window.adeptDesktop?.approvalNotice?.(notices).catch(console.error);
    }, GATHER_MS);
  }, [t, watch]);
  React.useEffect(
    () =>
      window.adeptDesktop?.onScreenLocked?.(value => {
        locked.current = value;
        if (!value && watch.tellAgain()) tell();
      }),
    [tell, watch],
  );

  /** The switch in the settings. The number in the title does not depend on it. */
  const onChange = React.useCallback(
    (value: boolean) => {
      setOn(value);
      wanted.current = value;
      try {
        window.localStorage.setItem(NOTICES_KEY, value ? "on" : "off");
      } catch {
        // The choice lasts as long as the window.
      }
      // Turned on, too: a request that came just before is an old one.
      watch.forget();
      if (value) return;
      // No approval is left to keep a notification for: those on the screen go.
      void window.adeptDesktop?.approvalsWaiting?.([]).catch(console.error);
    },
    [watch],
  );

  const setInbox = React.useCallback(
    (items: InboxItem[]) => {
      setItems(items);
      const news = watch.receive(items, Date.now());
      void window.adeptDesktop?.approvalsWaiting?.(waitingApprovals(items).map(i => i.id)).catch(console.error);
      if (news) tell();
    },
    [tell, watch],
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

  /** Only the desktop app has notifications. */
  const noticeSwitch = window.adeptDesktop?.approvalNotice ? { on, onChange } : undefined;
  return { inbox, setInbox, inboxLost, waiting, revealApproval, noticeSwitch };
}
