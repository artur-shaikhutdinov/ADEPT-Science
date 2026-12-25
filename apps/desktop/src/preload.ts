import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("adeptDesktop", {
  bootstrap: () => ipcRenderer.invoke("desktop:bootstrap"),
  saveFigure: (format: string, bytes: Uint8Array, metadata: unknown) =>
    ipcRenderer.invoke("desktop:save-figure", format, bytes, metadata),
  plotPdf: (svg: string, width: number, height: number) => ipcRenderer.invoke("desktop:plot-pdf", svg, width, height),
  library: (pid: string, action: string, params: Record<string, unknown>) =>
    ipcRenderer.invoke("desktop:library", pid, action, params),
  pickDataset: (pid: string) => ipcRenderer.invoke("desktop:dataset", pid),
  saveComparison: (pid: string, md: string, json: string, token?: string) =>
    ipcRenderer.invoke("desktop:comparison", pid, md, json, token),
  saveDataset: (pid: string, q: unknown) => ipcRenderer.invoke("desktop:dataset", pid, q),
  pickProject: () => ipcRenderer.invoke("desktop:pick-project"),
  setTitleBarTheme: (theme: "dark" | "light") => ipcRenderer.invoke("desktop:set-titlebar-theme", theme),
  approvalNotice: (notice: unknown) => ipcRenderer.invoke("desktop:approval-notice", notice),
  onApprovalOpen: (open: (target: unknown) => void) => {
    const listener = (_event: unknown, target: unknown) => open(target);
    ipcRenderer.on("desktop:approval-open", listener);
    return () => {
      ipcRenderer.removeListener("desktop:approval-open", listener);
    };
  },
  setSecret: (envRef: string, value: string) => ipcRenderer.invoke("desktop:secret-set", envRef, value),
  deleteSecret: (envRef: string) => ipcRenderer.invoke("desktop:secret-delete", envRef),
  updateSecurityPolicy: (patch: unknown, expectedRevision?: number) =>
    ipcRenderer.invoke("desktop:update-security-policy", patch, expectedRevision),
  finishTrial: (report: unknown) => ipcRenderer.invoke("desktop:trial-end", report),
});
