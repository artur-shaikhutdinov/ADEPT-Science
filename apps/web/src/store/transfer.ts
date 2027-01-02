import { create } from "zustand";
import type { MissingExternalDataset, TransferProgress } from "../../../../packages/contracts/src/browser.ts";
import type { DesktopArchiveOpenEvent } from "../bootstrap.ts";

export type TransferWizardMode = "export" | "import";

export type WebDownloadTarget = {
  handleId: string;
  displayName: string;
};

type TransferUiState = {
  wizardOpen: boolean;
  wizardMode: TransferWizardMode;
  exportProjectId: string | null;
  activeOperation: TransferProgress | null;
  pendingArchiveOpen: DesktopArchiveOpenEvent | null;
  downloadsByOp: Record<string, WebDownloadTarget>;
  missingExternalByProject: Record<string, MissingExternalDataset[]>;

  openExport: (projectId: string | null) => void;
  openImport: (incoming?: DesktopArchiveOpenEvent | null) => void;
  closeWizard: () => void;
  consumePendingArchiveOpen: () => DesktopArchiveOpenEvent | null;
  applyProgress: (progress: TransferProgress | null) => void;
  rememberDownload: (operationId: string, target: WebDownloadTarget) => void;
  rememberMissingExternal: (projectId: string, items: MissingExternalDataset[]) => void;
  clearMissingExternal: (projectId: string) => void;
};

export const useTransferStore = create<TransferUiState>((set, get) => ({
  wizardOpen: false,
  wizardMode: "export",
  exportProjectId: null,
  activeOperation: null,
  pendingArchiveOpen: null,
  downloadsByOp: {},
  missingExternalByProject: {},

  openExport: projectId =>
    set({
      wizardOpen: true,
      wizardMode: "export",
      exportProjectId: projectId,
    }),

  openImport: incoming =>
    set(s => ({
      wizardOpen: true,
      wizardMode: "import",
      pendingArchiveOpen: incoming !== undefined ? incoming : s.pendingArchiveOpen,
    })),

  closeWizard: () => set({ wizardOpen: false }),

  consumePendingArchiveOpen: () => {
    const cur = get().pendingArchiveOpen;
    if (cur) set({ pendingArchiveOpen: null });
    return cur;
  },

  applyProgress: progress =>
    set(s => {
      if (!progress) return { activeOperation: null };
      if (
        s.activeOperation &&
        s.activeOperation.operationId === progress.operationId &&
        s.activeOperation.updatedAt > progress.updatedAt
      ) {
        return s;
      }
      return { activeOperation: progress };
    }),

  rememberDownload: (operationId, target) =>
    set(s => ({
      downloadsByOp: { ...s.downloadsByOp, [operationId]: target },
    })),

  rememberMissingExternal: (projectId, items) =>
    set(s => ({
      missingExternalByProject: { ...s.missingExternalByProject, [projectId]: items },
    })),

  clearMissingExternal: projectId =>
    set(s => {
      const next = { ...s.missingExternalByProject };
      delete next[projectId];
      return { missingExternalByProject: next };
    }),
}));
