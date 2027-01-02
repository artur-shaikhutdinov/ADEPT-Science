import type {
  SkillLibraryReply,
  SkillLibraryCommand,
  EnvironmentCommand,
  EnvironmentReply,
  DesktopAnswer,
  RestoreReport,
  TransferOptionsInput,
  TransferPlan,
  TransferProgress,
  TransferStatusResult,
} from "../../../packages/contracts/src/browser.ts";
import type {
  HostConfig,
  HostConfigPatch,
  KeychainDeleteResult,
  KeychainSetResult,
} from "../../../packages/contracts/src/index.ts";
import type { ApprovalClick, ApprovalNotices, ApprovalTarget } from "./lib/approvalNotice.ts";
import type { LibraryAction, LibraryParams, LibraryResult } from "./lib/desktopLibrary.ts";

export type DesktopArchiveHandle = {
  handleId: string;
  displayName: string;
  formatHint?: "adept-zip" | "legacy-json";
  sizeBytes?: number;
};

export type DesktopArchiveOpenEvent =
  | { ok: true; handleId: string; displayName: string; formatHint: "adept-zip" | "legacy-json"; sizeBytes: number }
  | { ok: false; displayName: string; reason: string };

export type DesktopTransferPlanParams = {
  direction: "export" | "import";
  sourceProjectId?: string;
  handleId?: string;
  destHandleId?: string;
  options?: TransferOptionsInput;
};

export type DesktopTransferStartParams = {
  planId: string;
  planDigest: string;
  requestId: string;
  handleId?: string;
  destHandleId?: string;
  onProjectIdConflict?: "fail" | "inspect-only" | "close-existing";
  verifyOnly?: boolean;
};

export type DesktopTransferRebindSource = {
  datasetId: string;
  revision: number;
  digest: string;
};

export type BootstrapConfig = {
  wsUrl: string;
  token: string;
  /** The window takes answers only from this host. Undefined if it is not known. */
  hostId?: string;
  initialProject?: string;
  clientKind: "desktop" | "web";
  platform?: string;
};

declare global {
  interface Window {
    adeptDesktop?: {
      bootstrap: () => Promise<BootstrapConfig>;
      /** Starts a host in place of one that has failed. Use `nextHost()`. */
      nextHost?: (failedHostId: string, byUser: boolean) => Promise<DesktopAnswer<void>>;
      skillLibrary?: (
        projectId: string,
        command: SkillLibraryCommand | { kind: "preview"; id: string; remote?: string; allowCopy: boolean },
      ) => Promise<DesktopAnswer<SkillLibraryReply>>;
      environment?: (projectId: string, command: EnvironmentCommand) => Promise<DesktopAnswer<EnvironmentReply>>;
      pickProject: () => Promise<string | null>;
      transferPickSave?: (suggestedName?: string) => Promise<DesktopAnswer<DesktopArchiveHandle | null>>;
      transferPickOpen?: () => Promise<DesktopAnswer<DesktopArchiveHandle | null>>;
      transferPickDest?: (suggestedName?: string) => Promise<DesktopAnswer<DesktopArchiveHandle | null>>;
      transferPlan?: (params: DesktopTransferPlanParams) => Promise<DesktopAnswer<TransferPlan>>;
      transferStart?: (params: DesktopTransferStartParams) => Promise<DesktopAnswer<TransferProgress>>;
      transferStatus?: (params?: {
        operationId?: string;
        targetProjectId?: string;
      }) => Promise<DesktopAnswer<TransferStatusResult>>;
      transferCancel?: (operationId: string) => Promise<DesktopAnswer<TransferProgress>>;
      transferReport?: (operationId: string) => Promise<DesktopAnswer<RestoreReport>>;
      transferRebind?: (projectId: string, source: DesktopTransferRebindSource) => Promise<DesktopAnswer<unknown>>;
      transferPendingOpen?: () => Promise<DesktopArchiveOpenEvent | null>;
      onArchiveOpen?: (handler: (payload: DesktopArchiveOpenEvent) => void) => () => void;
      /** Use the functions of `lib/desktopLibrary.ts` for these four, which throw the failure. */
      library?: <A extends LibraryAction>(
        projectId: string,
        action: A,
        params: LibraryParams<A>,
      ) => Promise<DesktopAnswer<LibraryResult<A>>>;
      pickDataset?: (projectId: string) => Promise<DesktopAnswer<{ token: string; name: string } | null>>;
      saveDataset?: (projectId: string, query: object) => Promise<DesktopAnswer>;
      /** With a token also the table of the changed rows. Empty if the dialog was closed. */
      saveComparison?: (
        projectId: string,
        markdown: string,
        json: string,
        token?: string | null,
      ) => Promise<DesktopAnswer<"" | "✓">>;
      /** Asks where to save the figure, and writes where it comes from beside it. "extension": the name has another one. */
      saveFigure?: (
        format: "pdf" | "png" | "svg" | "csv",
        bytes: Uint8Array,
        metadata: object,
      ) => Promise<"saved" | "exists" | "extension" | "cancelled">;
      /** The size is in millimetres. */
      plotPdf?: (svg: string, width: number, height: number) => Promise<Uint8Array<ArrayBuffer>>;
      setTitleBarTheme?: (theme: "dark" | "light") => Promise<void>;
      approvalNotice?: (notices: ApprovalNotices) => Promise<void>;
      /** All approvals that wait now: the notifications of the others go. */
      approvalsWaiting?: (ids: string[]) => Promise<void>;
      /** A decision from a notification did not reach the host; brings the window to the front. */
      approvalFailed?: () => Promise<void>;
      onApprovalOpen?: (open: (target: ApprovalTarget) => void) => () => void;
      onApprovalDecide?: (decide: (click: ApprovalClick) => void) => () => void;
      onScreenLocked?: (locked: (value: boolean) => void) => () => void;
      setSecret?: (envRef: string, value: string) => Promise<KeychainSetResult>;
      deleteSecret?: (envRef: string) => Promise<KeychainDeleteResult>;
      updateSecurityPolicy?: (patch: HostConfigPatch, expectedRevision?: number) => Promise<HostConfig>;
    };
  }
}

/** Starts a host in place of one that has failed, and returns where it is. Only the desktop app can do that. */
export async function nextHost(failedHostId: string, byUser: boolean): Promise<BootstrapConfig> {
  const answer = await window.adeptDesktop!.nextHost!(failedHostId, byUser);
  if (!answer.ok) throw new Error(answer.failure.message);
  return await window.adeptDesktop!.bootstrap();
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
