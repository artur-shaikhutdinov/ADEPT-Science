import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {randomBytes} from "node:crypto";
import {execFile,spawn} from "node:child_process";
import {once} from "node:events";
import {createRequire} from "node:module";
import {promisify} from "node:util";
import {setTimeout as pause} from "node:timers/promises";
import {address,call,entry} from "../src/local.ts";
import {failureOf} from "../src/review.ts";

export async function until<T>(read:()=>Promise<T>, matches:(value:T)=>boolean, label:string):Promise<T>{
  let last:T|undefined;
  const end=Date.now()+25000;
  while(Date.now()<end){
    last=await read();
    if(matches(last))return last;
    await pause(30);
  }
  throw Error(label+" timed out. Last observation: "+JSON.stringify(last));
}
export async function cli(root:string,method:string,...args:string[]){
  try {const {stdout}=await promisify(execFile)(process.execPath,[entry("cli"),method,root,...args],{timeout:35000});
    return {status:0,value:JSON.parse(stdout)};
  }catch(e){if(e.code!==1)throw e;return {status:1,value:JSON.parse(e.stderr.trim())};}
}
export async function desktop(profile:string,project:string,base:string){
  const folder=fs.mkdtempSync(path.join(base,"driver-"));
  const env={...process.env,ADEPT_PROJECT:project,ADEPT_PROFILE:profile,ADEPT_DRIVER:folder};
  delete env.ELECTRON_RUN_AS_NODE;
  const electron=createRequire(import.meta.url)("electron");
  const child=spawn(electron,[path.resolve("test/desktop-driver.cjs")],{env,stdio:"inherit",windowsHide:true});
  const exited=once(child,"exit");
  let sequence=0;
  async function run(action:string){
    const file=path.join(folder,++sequence+".json");
    fs.writeFileSync(file+".tmp",JSON.stringify({action}));fs.renameSync(file+".tmp",file);
    await until(async()=>{
      if(child.exitCode!==null || child.signalCode)throw Error("Electron exited while waiting for "+action);
      return fs.existsSync(file+".reply");
    },Boolean,action);
    const result=JSON.parse(fs.readFileSync(file+".reply","utf8"));
    assert.ok(!result.error,result.error);
    return result;
  }
  return {run, state:(matches:(s:any)=>boolean,label:string)=>until(()=>run("read"),matches,label),
    async close(){
      if(child.exitCode===null && !child.signalCode){
        try{await run("close");}catch(err){if(child.exitCode===null && !child.signalCode){child.kill();throw err;}}
      }
      await exited;
    }};
}
// Both clients use this authenticated local relay. Tests can hold or drop a frame
// while the real writer behind it continues to use its production transport.
export async function relay(root:string,backend:string){
  const token=randomBytes(32).toString("hex");
  fs.mkdirSync(path.join(root,".adept"),{recursive:true});
  fs.writeFileSync(path.join(root,".adept","session.key"),token,{mode:0o600});
  type Frame={method:string;args:any[]};
  const hooks={before:async(_r:Frame):Promise<boolean>=>true,after:async(_r:Frame):Promise<boolean>=>true};
  const server=net.createServer(sock=>{
    let text="";
    sock.on("error",()=>{});
    const read=async(chunk:string)=>{
      text+=chunk;
      if(text.length>65536){sock.destroy();return;}
      if(!text.includes("\n"))return;
      sock.off("data",read);
      try {
        const frame=JSON.parse(text);
        if(frame.token!==token || !Array.isArray(frame.args)){sock.destroy();return;}
        if(!await hooks.before(frame)){sock.destroy();return;}
        const value=await call(backend,frame.method,frame.args);
        if(!await hooks.after(frame)){sock.destroy();return;}
        sock.end(JSON.stringify({ok:true,value})+"\n");
      }catch(error){
        const failure=failureOf(error,"TRANSPORT_ERROR");
        sock.end(JSON.stringify({ok:false,error:failure.message,failure})+"\n");
      }
    };
    sock.setEncoding("utf8");sock.on("data",read);
  });
  server.listen(address(root));await once(server,"listening");
  if(process.platform!=="win32")fs.chmodSync(address(root),0o600);
  return {hooks,close:()=>new Promise<void>(resolve=>server.close(()=>resolve()))};
}
