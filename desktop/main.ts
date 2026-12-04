import {app,BrowserWindow,ipcMain} from "electron";
import {fileURLToPath} from "node:url";
import fs from "node:fs";
import path from "node:path";
import {ensure,call} from "../src/local.ts";
const profile=process.env.ADEPT_PROFILE;
if(profile) app.setPath("userData",profile);
const project=path.resolve(process.env.ADEPT_PROJECT || path.join(app.getPath("userData"),"research"));
const page=fileURLToPath(new URL("./index.html",import.meta.url));
const preload=fileURLToPath(new URL("./preload.cjs",import.meta.url));
const methods=new Set(["inspect","notebook","evidence","demo","accept","reject","job","load","cancel","lines"]);
let win:BrowserWindow;
function open(){
  win=new BrowserWindow({width:1090,height:760,minWidth:650,minHeight:430,backgroundColor:"#f5f4ee",
    show:!process.env.ADEPT_PROBE_FILE,webPreferences:{preload,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  win.webContents.on("will-navigate",event=>event.preventDefault());
  win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
  return win.loadFile(page);
}
ipcMain.handle("research",(event,method,args)=>{
  if(event.sender!==win.webContents||!methods.has(method)||!Array.isArray(args))throw Error("Invalid request");
  return call(project,method,args);
});
app.on("window-all-closed",()=>app.quit());
ipcMain.once("workspace-ready",async()=>{
  const file=process.env.ADEPT_PROBE_FILE;
  if(!file)return;
  const ready=Date.now();
  try {
    let samples:number[]=[];
    const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
    const read=(script:string)=>win.webContents.executeJavaScript(script);
    const mode=process.env.ADEPT_PROBE_MODE;
    if(mode==="startup")await delay(1500);
    const daemon=await call(project,"ping");
    let review=null;
    if(mode==="science"){
      await read("Array.from(document.querySelectorAll('article')).find(el=>el.querySelector('h2').textContent==='R2').querySelector('button').click()");
      for(let i=0;i<100 && !await read("Boolean(document.querySelector('img'))");i++)await delay(30);
      review=await read(`(()=>{
        const details=Array.from(document.querySelectorAll("details"));
        const value=label=>details.find(d=>d.querySelector("summary").textContent===label).querySelector("pre").textContent;
        return {execution:JSON.parse(value("Execution")),input:JSON.parse(value("Inputs")),
          source:value("Source"),environment:JSON.parse(value("Environment")),
          svg:decodeURIComponent(document.querySelector("img").src.split(",").slice(1).join(",")),
          checks:Array.from(document.querySelectorAll(".panel dt")).map(el=>el.textContent)};
      })()`);
    }
    if(mode==="load"){
      win.webContents.debugger.attach("1.3");
      await read("Array.from(document.querySelectorAll('nav button')).find(b=>b.textContent==='Process output').click()");
      await read("document.getElementById('filter').focus()");
      await call(project,"load",[100000,12]);
      // Include dispatch, Chromium input handling and the following renderer frame.
      for(let i=0;i<60;i++){
        await read("window.frameComplete=false");
        const start=performance.now();
        await win.webContents.debugger.sendCommand("Input.insertText",{text:"x"});
        await read("new Promise((ok,fail)=>{const t=setTimeout(()=>fail(Error('input timeout')),2000);function poll(){if(window.frameComplete){clearTimeout(t);ok()}else requestAnimationFrame(poll)}poll()})");
        samples.push(performance.now()-start);
        await delay(12);
      }
      const job=await call(project,"job");
      if(job.state!=="running")throw Error("Input samples did not overlap the load");
      win.webContents.debugger.detach();
    }
    let cursor=Number(await read("document.querySelector('#cursor').dataset.count"));
    if(mode==="reconnect"){
      for(let i=0;i<300 && cursor!==100000;i++){await delay(50);cursor=Number(await read("document.querySelector('#cursor').dataset.count"));}
      if(cursor!==100000)throw Error("Reopened renderer failed to replay the complete log");
    }
    // Electron reports workingSetSize in KiB. The independent project service is outside this tree.
    const metrics=app.getAppMetrics().map(({type,memory})=>({type,kib:memory.workingSetSize}));
    const history=await call(project,"inspect");
    fs.writeFileSync(file,JSON.stringify({ready,metrics,daemon,cursor,samples,review,history:history.sequence,job:await call(project,"job")}));
  } catch(e){fs.writeFileSync(file,JSON.stringify({error:String(e)}));process.exitCode=1;}
  finally {win.close();}
});
app.whenReady().then(async()=>{
  await ensure(project);
  await open();
}).catch(error=>{
  if(process.env.ADEPT_PROBE_FILE)fs.writeFileSync(process.env.ADEPT_PROBE_FILE,JSON.stringify({error:String(error)}));
  console.error(error);
  app.exit(1);
});
