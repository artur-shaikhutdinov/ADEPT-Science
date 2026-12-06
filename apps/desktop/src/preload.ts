import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("adeptDesktop", {
  bootstrap: () => ipcRenderer.invoke("desktop:bootstrap"),
  pickProject: () => ipcRenderer.invoke("desktop:pick-project"),
  setTitleBarTheme: (theme: "dark" | "light") => ipcRenderer.invoke("desktop:set-titlebar-theme", theme),
  finishTrial: (report: unknown) => ipcRenderer.invoke("desktop:trial-end", report),
});
