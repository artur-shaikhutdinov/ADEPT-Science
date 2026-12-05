import {app,BrowserWindow,ipcMain} from "electron";
import {fileURLToPath} from "node:url";
import fs from "node:fs";
import path from "node:path";
import {ensure,call} from "../src/local.ts";
import {failureOf} from "../src/review.ts";
if(process.env.ADEPT_PROFILE) app.setPath("userData",process.env.ADEPT_PROFILE);
const project=path.resolve(process.env.ADEPT_PROJECT || path.join(app.getPath("userData"),"research"));
const page=fileURLToPath(new URL("./index.html",import.meta.url));
const preload=fileURLToPath(new URL("./preload.cjs",import.meta.url));
const methods=new Set(["inspect","verify","subscribe","review","receipt","notebook","evidence","demo","sandbox.probe","run.start","run.status","run.logs","run.cancel","job","load","cancel","lines"]);
const probe=process.env.ADEPT_PROBE_FILE;
function stage(name:string){if(probe)fs.appendFileSync(probe+".stage",name+"\n");}
let win:BrowserWindow;
ipcMain.handle("research",async(event,method,args)=>{
  if(event.sender!==win.webContents||!methods.has(method)||!Array.isArray(args))throw Error("Invalid request");
  try {
    if(method==="inspect")await ensure(project);
    return {ok:true,value:await call(project,method,args)};
  } catch (error) {return {ok:false,failure:failureOf(error,"TRANSPORT_ERROR")};}
});
ipcMain.handle("workspace-ready",async()=>{
  if(!probe)return null;
  stage("React workspace ready");
  return {mode:process.env.ADEPT_PROBE_MODE,ready:Date.now(),daemon:await call(project,"ping")};
});
ipcMain.handle("trial-end",async(event,data)=>{
  if(!probe||event.sender!==win.webContents)throw Error("No active trial");
  stage("Trial completed");
  const metrics=app.getAppMetrics().map(({type,memory})=>({type,kib:memory.workingSetSize}));
  fs.writeFileSync(probe,JSON.stringify({...data,metrics}));
  // The observer samples memory from outside the measured process tree.
  for(let i=0;i<300 && !fs.existsSync(probe+".ack");i++)await new Promise(r=>setTimeout(r,20));
  stage("Observer acknowledged");
  setImmediate(()=>win.close());
});
app.on("window-all-closed",()=>app.quit());
app.whenReady().then(async()=>{
  stage("Electron ready");
  win=new BrowserWindow({width:1090,height:760,minWidth:650,minHeight:430,backgroundColor:"#f5f4ee",
    webPreferences:{preload,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  win.webContents.on("will-navigate",event=>event.preventDefault());
  win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
  win.once("closed",()=>{if(probe)fs.writeFileSync(probe+".closed","");});
  win.webContents.on("render-process-gone",(_event,details)=>stage("Renderer exited "+details.reason));
  win.webContents.on("preload-error",(_event,_file,error)=>stage("Preload error "+error.message));
  await win.loadFile(page);
  stage("Timeline loaded");
  if(probe){win.show();win.focus();}
}).catch(error=>{if(probe)fs.writeFileSync(probe,JSON.stringify({error:String(error)}));console.error(error);app.exit(1);});
