import { contextBridge, ipcRenderer } from "electron";

function subscribe(channel: string, use: (value: unknown) => void) {
  const listener = (_event: unknown, value: unknown) => use(value);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

contextBridge.exposeInMainWorld("adeptDesktop", {
  bootstrap: () => ipcRenderer.invoke("desktop:bootstrap"),
  nextHost: (failedHostId: string, byUser: boolean) => ipcRenderer.invoke("desktop:next-host", failedHostId, byUser),
  saveFigure: (format: string, bytes: Uint8Array, metadata: unknown) =>
    ipcRenderer.invoke("desktop:save-figure", format, bytes, metadata),
  plotPdf: (svg: string, width: number, height: number) => ipcRenderer.invoke("desktop:plot-pdf", svg, width, height),
  skillLibrary: (pid: string, command: unknown) => ipcRenderer.invoke("desktop:skill-library", pid, command),
  environment: (pid: string, command: unknown) => ipcRenderer.invoke("desktop:environment", pid, command),
  library: (pid: string, action: string, params: Record<string, unknown>) =>
    ipcRenderer.invoke("desktop:library", pid, action, params),
  pickDataset: (pid: string) => ipcRenderer.invoke("desktop:dataset", pid),
  saveComparison: (pid: string, md: string, json: string, token?: string) =>
    ipcRenderer.invoke("desktop:comparison", pid, md, json, token),
  saveDataset: (pid: string, q: unknown) => ipcRenderer.invoke("desktop:dataset", pid, q),
  pickProject: () => ipcRenderer.invoke("desktop:pick-project"),
  transferPickSave: (suggestedName?: string) => ipcRenderer.invoke("desktop:transfer-pick-save", suggestedName),
  transferPickOpen: () => ipcRenderer.invoke("desktop:transfer-pick-open"),
  transferPickDest: (suggestedName?: string) => ipcRenderer.invoke("desktop:transfer-pick-dest", suggestedName),
  transferPlan: (params: unknown) => ipcRenderer.invoke("desktop:transfer-plan", params),
  transferStart: (params: unknown) => ipcRenderer.invoke("desktop:transfer-start", params),
  transferStatus: (params?: unknown) => ipcRenderer.invoke("desktop:transfer-status", params),
  transferCancel: (operationId: string) => ipcRenderer.invoke("desktop:transfer-cancel", operationId),
  transferReport: (operationId: string) => ipcRenderer.invoke("desktop:transfer-report", operationId),
  transferRebind: (projectId: string, source: unknown) =>
    ipcRenderer.invoke("desktop:transfer-rebind", projectId, source),
  transferPendingOpen: () => ipcRenderer.invoke("desktop:transfer-pending-open"),
  onArchiveOpen: (handler: (payload: unknown) => void) => subscribe("desktop:archive-open", handler),
  setTitleBarTheme: (theme: "dark" | "light") => ipcRenderer.invoke("desktop:set-titlebar-theme", theme),
  approvalNotice: (notices: unknown) => ipcRenderer.invoke("desktop:approval-notice", notices),
  approvalsWaiting: (ids: unknown) => ipcRenderer.invoke("desktop:approvals-waiting", ids),
  approvalFailed: () => ipcRenderer.invoke("desktop:approval-failed"),
  onApprovalOpen: (open: (target: unknown) => void) => subscribe("desktop:approval-open", open),
  onApprovalDecide: (decide: (click: unknown) => void) => subscribe("desktop:approval-decide", decide),
  onScreenLocked: (locked: (value: unknown) => void) => subscribe("desktop:screen-locked", locked),
  setSecret: (envRef: string, value: string) => ipcRenderer.invoke("desktop:secret-set", envRef, value),
  deleteSecret: (envRef: string) => ipcRenderer.invoke("desktop:secret-delete", envRef),
  updateSecurityPolicy: (patch: unknown, expectedRevision?: number) =>
    ipcRenderer.invoke("desktop:update-security-policy", patch, expectedRevision),
});
