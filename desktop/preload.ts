import {contextBridge,ipcRenderer} from "electron";
contextBridge.exposeInMainWorld("adept",{
  request:(method:string,...args:unknown[])=>ipcRenderer.invoke("research",method,args),
  ready:()=>ipcRenderer.invoke("workspace-ready"),
  finish:(report:unknown)=>ipcRenderer.invoke("trial-end",report)
});
