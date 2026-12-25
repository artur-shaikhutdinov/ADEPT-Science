import { randomBytes } from "node:crypto";
import { approvalToast, toastXml, type ToastAction, type ToastButton, type ToastLine } from "./approval-toast.ts";

/**
 * OS notifications for approvals that wait for the user (#111). The renderer says which approvals are news and what
 * stands in them; this module shows them, and hands a click back. It decides nothing itself: a decision goes to the
 * renderer, which sends it to the host in the same way as its own buttons. No Electron import, so it can be unit-tested
 * under Node.
 */

/** `appId` of builder.cjs. Windows knows the app, and the shortcut that gives its name and icon, by this ID. */
export const APP_USER_MODEL_ID = "science.adept.desktop";
/** `productName` of builder.cjs, and so of the .exe. Electron names the shortcut after it. */
export const PRODUCT_NAME = "ADEPT Science";

/** What a click opens. Null means Needs You: several approvals, or none in particular. */
export type ApprovalTarget = { projectId: string; threadId: string | null } | null;
export type ApprovalClick = {
  projectId: string;
  threadId: string | null;
  approvalId: string;
  decision: Exclude<ToastAction, "open">;
  reason: string | null;
};

const LABELS = ["tool", "request", "requestClipped", "reason", "allow-once", "allow-session", "deny", "open"] as const;
export type ApprovalNotice = {
  /** Needs You item. */
  id: string;
  projectId: string;
  threadId: string | null;
  approvalId: string;
  title: string;
  /** Project and permission mode. */
  context: string;
  /** Project and kind of request, no content: for a system that does not tell us whether the screen is locked. */
  brief: string;
  tool: string;
  summary: string;
  /** The kind of the tool, in our words, as a statement of the agent. */
  kind: string | null;
  /** False if the request has more than tool and summary say, for example permissions. */
  whole: boolean;
};
export type ApprovalNotices = {
  notices: ApprovalNotice[];
  /** The rest of many approvals that came together. */
  others: { title: string; body: string; ids: string[] } | null;
  /** All that a locked screen may show. */
  locked: { title: string; ids: string[] };
  labels: Record<(typeof LABELS)[number], string>;
};

const MAX_NOTICES = 3;
const MAX_IDS = 10_000;
const MAX_LABEL = 160;
/** The renderer cuts longer texts to less than this, which is still far more than a notification shows. */
const MAX_AGENT_TEXT = 4000;
const MAX_REASON = 500;
const TWICE_MS = 1000;

const invalid = (what: string) => new Error(`Invalid approval notice: ${what}`);

function id(value: unknown): string {
  if (typeof value !== "string" || !/^[\w.:-]{1,256}$/.test(value)) throw invalid("ID");
  return value;
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("shape");
  return value as Record<string, unknown>;
}
/** A text of our own, on one line. */
function line(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_LABEL) throw invalid("text");
  return value.replace(/[\p{Cc}\p{Cf}]/gu, " ");
}
function flag(value: unknown): boolean {
  if (typeof value !== "boolean") throw invalid("flag");
  return value;
}
function agentText(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_AGENT_TEXT) throw invalid("text");
  return value;
}

export function parseWaiting(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > MAX_IDS) throw invalid("IDs");
  return raw.map(id);
}

/** The renderer's request with only the known fields, or an error. */
export function parseApprovalNotices(raw: unknown): ApprovalNotices {
  const { notices, others, locked, labels } = record(raw);
  if (!Array.isArray(notices) || !notices.length || notices.length > MAX_NOTICES) throw invalid("number");
  const names = record(labels);
  const rest = others === null ? null : record(others);
  const general = record(locked);
  return {
    notices: notices.map(record).map(n => ({
      id: id(n.id),
      projectId: id(n.projectId),
      threadId: n.threadId === null ? null : id(n.threadId),
      approvalId: id(n.approvalId),
      title: line(n.title),
      context: line(n.context),
      brief: line(n.brief),
      tool: agentText(n.tool),
      summary: agentText(n.summary),
      kind: n.kind === null ? null : line(n.kind),
      whole: flag(n.whole),
    })),
    others: rest && { title: line(rest.title), body: line(rest.body), ids: parseWaiting(rest.ids) },
    locked: { title: line(general.title), ids: parseWaiting(general.ids) },
    labels: Object.fromEntries(LABELS.map(name => [name, line(names[name])])) as ApprovalNotices["labels"],
  };
}

/** The part of Electron's `Notification` class that is used here. */
type NativeNotification = {
  on(event: "click", listener: () => void): unknown;
  on(event: "failed", listener: (event: unknown, error: string) => void): unknown;
  show(): void;
  close(): void;
};
type NativeNotificationClass = {
  new (options: { id: string; title: string; body: string; toastXml?: string }): NativeNotification;
  isSupported(): boolean;
};
/** What Electron reports of a click on Windows. */
export type Activation = { type: string; arguments: string; userInputs?: Record<string, string> };

type Entry = {
  /** The notification goes when none of these approvals waits any more. */
  ids: readonly string[];
  target: ApprovalTarget;
  approvalId?: string;
};
type Shown = Entry & { native: NativeNotification; buttons: readonly ToastButton[] };

type Deps = {
  Native: NativeNotificationClass;
  platform: string;
  open: (target: ApprovalTarget) => void;
  decide: (click: ApprovalClick) => void;
  /** For a click that belongs to no notification of this run, or to one that was used: only the window comes. */
  unknown: () => void;
};

/** The notifications on the screen and in the notification list of the system. */
export class ApprovalToasts {
  /** By a random token, which is all that a notification itself knows. Each is good for one click. */
  private readonly shown = new Map<string, Shown>();
  private used = { token: "", at: 0 };
  private locked = false;
  private readonly deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  get isLocked() {
    return this.locked;
  }

  /** `textScale` is the text size that is set in Windows, 1 for the usual one. */
  show({ notices, others, locked, labels }: ApprovalNotices, textScale = 1) {
    const windows = this.deps.platform === "win32";
    const button = (action: ToastAction): ToastButton => ({ action, label: labels[action] });
    if (this.locked) {
      this.closeAll();
      this.put({ ids: locked.ids, target: null }, { title: locked.title, body: "" });
      return;
    }
    for (const n of notices) {
      const entry = {
        ids: [n.id],
        target: { projectId: n.projectId, threadId: n.threadId },
        approvalId: n.approvalId,
      };
      const { tool, request, kind, complete: readable } = approvalToast(n, textScale);
      const complete = readable && n.whole;
      const lines = [
        ...(tool ? [{ label: labels.tool, text: tool }] : []),
        { label: complete ? labels.request : labels.requestClipped, text: request },
      ];
      if (windows) {
        const actions: ToastAction[] = complete ? ["allow-once", "allow-session", "deny"] : ["open", "deny"];
        this.put(entry, { title: n.title, body: n.context, lines, kind, reason: labels.reason }, actions.map(button));
      } else {
        // No buttons: how much of the text macOS shows beside them is not known to us. Linux does not tell us that the
        // screen is locked, so there the content stays out.
        const details = [n.context, ...(kind ? [kind] : []), ...lines.map(x => `${x.label}: ${x.text}`)].join("\n");
        this.put(entry, { title: n.title, body: this.deps.platform === "darwin" ? details : n.brief });
      }
    }
    if (others) this.put({ ids: others.ids, target: null }, others, windows ? [button("open")] : []);
  }

  private put(
    entry: Entry,
    text: { title: string; body: string; lines?: readonly ToastLine[]; kind?: string | null; reason?: string },
    buttons: readonly ToastButton[] = [],
  ) {
    const { Native, platform } = this.deps;
    try {
      if (!Native.isSupported()) return;
      const token = randomBytes(16).toString("hex");
      // Some Linux desktops read the text as markup.
      const plain = (s: string) => s.replace(/</g, "‹").replace(/>/g, "›");
      const native = new Native({
        id: token,
        title: plain(text.title),
        body: plain(text.body),
        ...(platform === "win32" ? { toastXml: toastXml(token, text, buttons) } : {}),
      });
      native.on("click", () => this.click(token, null));
      native.on("failed", (_event, error) => console.error("Approval notification failed:", error));
      this.shown.set(token, { ...entry, native, buttons });
      native.show();
    } catch (error) {
      // The window title still shows the waiting approval.
      console.error("Approval notification failed:", error);
    }
  }

  /** Windows: a click on a notification or its buttons, also on one of an earlier run. Electron reports some twice. */
  activated({ type, arguments: args, userInputs }: Activation) {
    const given = new URLSearchParams(args);
    const token = given.get("tag") ?? "";
    const action = type === "click" ? null : (given.get("action") ?? "");
    // A click on the text has an event of its own.
    if (action !== null || !this.shown.has(token)) this.click(token, action, userInputs?.reason);
  }

  private click(token: string, action: string | null, reason = "") {
    const entry = this.shown.get(token);
    this.shown.delete(token);
    // The second report of the same click, not a click of the user.
    if (token === this.used.token && Date.now() - this.used.at < TWICE_MS) return;
    this.used = { token, at: Date.now() };
    if (!entry) return this.deps.unknown();
    if (action === null || action === "open") return this.deps.open(entry.target);
    const decision = entry.buttons.find(b => b.action === action)?.action;
    if (!decision || decision === "open" || !entry.target || !entry.approvalId) return this.deps.unknown();
    const plain = reason.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
    this.deps.decide({
      ...entry.target,
      approvalId: entry.approvalId,
      decision,
      reason: [...plain].slice(0, MAX_REASON).join("") || null,
    });
  }

  /** Takes away the notifications of approvals that do not wait any more, wherever they were decided. */
  keep(waiting: readonly string[]) {
    const still = new Set(waiting);
    for (const [token, entry] of this.shown) if (!entry.ids.some(x => still.has(x))) this.close(token);
  }

  /** Nothing of a request stays readable on a locked screen. The renderer sends it again after the unlocking. */
  setLocked(locked: boolean) {
    this.locked = locked;
    this.closeAll();
  }

  closeAll() {
    for (const token of this.shown.keys()) this.close(token);
  }

  private close(token: string) {
    const entry = this.shown.get(token);
    this.shown.delete(token);
    try {
      entry?.native.close();
    } catch (error) {
      console.error("Approval notification not removed:", error);
    }
  }
}

/** `TextScaleFactor` in the output of `reg query`, 100 to 225; 1 if the user never changed the text size. */
export function parseTextScale(regOutput: string): number {
  const percent = Number(/TextScaleFactor\s+REG_DWORD\s+(0x[0-9a-f]+)/i.exec(regOutput)?.[1] ?? 100);
  return percent >= 100 && percent <= 400 ? percent / 100 : 1;
}

export function bringToFront(win: { isMinimized(): boolean; restore(): void; show(): void; focus(): void }) {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
