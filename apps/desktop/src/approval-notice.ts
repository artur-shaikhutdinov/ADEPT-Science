/**
 * OS notifications for approvals that wait for the user (#111). The renderer decides when and with which words; this
 * module only checks its request, shows it and hands the IDs back on a click. A notification has no buttons: nothing is
 * approved or rejected outside the window. No Electron import, so it can be unit-tested under Node.
 */
export type ApprovalTarget = { projectId: string; threadId: string | null };
export type ApprovalNotice = { title: string; body: string; target: ApprovalTarget };

/** `appId` of builder.cjs. Windows shows notifications under the name of the installed shortcut that has this ID. */
export const APP_USER_MODEL_ID = "science.adept.desktop";

const MAX_TITLE = 120;
const MAX_BODY = 1000;
/** Windows keeps old notifications in its list, where they can still be clicked. */
const MAX_KEPT = 20;

const isId = (value: unknown): value is string => typeof value === "string" && /^[\w.:-]{1,128}$/.test(value);

function plainText(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error("Invalid approval notice text");
  // Some Linux desktops read the text as markup. Control and direction characters have no use here either.
  return value
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, " ");
}

/** The renderer's request with only the known fields, or an error. */
export function parseApprovalNotice(raw: unknown): ApprovalNotice {
  if (!raw || typeof raw !== "object") throw new Error("Invalid approval notice");
  const { title, body, projectId, threadId } = raw as Record<string, unknown>;
  if (!isId(projectId) || !(threadId === null || isId(threadId))) throw new Error("Invalid approval notice target");
  return {
    title: plainText(title, MAX_TITLE),
    body: plainText(body, MAX_BODY),
    target: { projectId, threadId },
  };
}

/** The part of Electron's `Notification` class that is used here. */
type NativeNotification = {
  on(event: "click", listener: () => void): unknown;
  on(event: "failed", listener: (event: unknown, error: string) => void): unknown;
  show(): void;
};
type NativeNotificationClass = {
  new (options: { title: string; body: string }): NativeNotification;
  isSupported(): boolean;
};

/** Shows notices with the system's notifications, and calls `open` when the user clicks one. Never throws. */
export function approvalNotifier(Native: NativeNotificationClass, open: (target: ApprovalTarget) => void) {
  // A notification that is garbage-collected loses its click.
  const kept: NativeNotification[] = [];
  return ({ title, body, target }: ApprovalNotice): void => {
    try {
      if (!Native.isSupported()) return;
      const native = new Native({ title, body });
      native.on("click", () => open(target));
      native.on("failed", (_event, error) => console.error("Approval notification failed:", error));
      kept.push(native);
      if (kept.length > MAX_KEPT) kept.shift();
      native.show();
    } catch (error) {
      // The window title still shows the waiting approval.
      console.error("Approval notification failed:", error);
    }
  };
}

/** Puts the window in front, also from the taskbar or the Dock. */
export function bringToFront(win: { isMinimized(): boolean; restore(): void; show(): void; focus(): void }) {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
