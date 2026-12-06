import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("adeptDesktop", {
  bootstrap: () => ipcRenderer.invoke("desktop:bootstrap"),
  pickProject: () => ipcRenderer.invoke("desktop:pick-project"),
  finishTrial: (report: unknown) => ipcRenderer.invoke("desktop:trial-end", report),
});
