import type { DesktopAnswer } from "../../../packages/contracts/src/browser.ts";
import type { ApprovalClick, ApprovalNotices, ApprovalTarget } from "./lib/approvalNotice.ts";

export type BootstrapConfig = {
  wsUrl: string;
  token: string;
  /** The window takes answers only from this host. Undefined if it is not known. */
  hostId?: string;
  initialProject?: string;
  clientKind: "desktop" | "web";
  platform?: string;
  probeMode?: string;
};

declare global {
  interface Window {
    adeptDesktop?: {
      bootstrap: () => Promise<BootstrapConfig>;
      pickProject: () => Promise<string | null>;
      /** Use the functions of `lib/desktopLibrary.ts` for these three, which throw the failure. */
      library?: (projectId: string, action: string, params: object) => Promise<DesktopAnswer<any>>;
      pickDataset?: (projectId: string) => Promise<DesktopAnswer<{ token: string; name: string } | null>>;
      saveDataset?: (projectId: string, query: object) => Promise<DesktopAnswer>;
      setTitleBarTheme?: (theme: "dark" | "light") => Promise<void>;
      approvalNotice?: (notices: ApprovalNotices) => Promise<void>;
      /** All approvals that wait now: the notifications of the others go. */
      approvalsWaiting?: (ids: string[]) => Promise<void>;
      /** A decision from a notification did not reach the host; brings the window to the front. */
      approvalFailed?: () => Promise<void>;
      onApprovalOpen?: (open: (target: ApprovalTarget) => void) => () => void;
      onApprovalDecide?: (decide: (click: ApprovalClick) => void) => () => void;
      onScreenLocked?: (locked: (value: boolean) => void) => () => void;
      setSecret?: (envRef: string, value: string) => Promise<any>;
      deleteSecret?: (envRef: string) => Promise<any>;
      updateSecurityPolicy?: (patch: unknown, expectedRevision?: number) => Promise<any>;
      finishTrial?: (report: unknown) => Promise<void>;
    };
    frameComplete?: boolean;
  }
}

const SESSION_KEY = "adept.web.bootstrap.v1";

export async function resolveBootstrap(): Promise<BootstrapConfig> {
  if (window.adeptDesktop?.bootstrap) {
    return await window.adeptDesktop.bootstrap();
  }

  const hash = window.location.hash.replace(/^#/, "");
  if (hash) {
    const params = new URLSearchParams(hash);
    const wsUrl = params.get("ws") || "";
    const token = params.get("token") || "";
    const hostId = params.get("host") || undefined;
    const initialProject = params.get("project") || undefined;
    if (wsUrl && token) {
      const cfg: BootstrapConfig = { wsUrl, token, hostId, initialProject, clientKind: "web" };
      try {
        window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(cfg));
      } catch {
        // This window works. After a reload it needs the address with the token again.
      }
      try {
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      } catch {
        // The token stays in the address bar of this window, where the user put it.
      }
      return cfg;
    }
  }

  try {
    const raw = window.sessionStorage.getItem(SESSION_KEY);
    if (raw) return JSON.parse(raw) as BootstrapConfig;
  } catch {
    // No storage, or a damaged entry: the error below says what is missing.
  }

  throw new Error("Missing ADEPT host connection config (wsUrl + token)");
}
