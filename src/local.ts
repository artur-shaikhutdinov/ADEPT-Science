import net from "node:net";
import os from "node:os";
import path from "node:path";
import * as fs from "node:fs";
import {spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {setTimeout as wait} from "node:timers/promises";
import {digest} from "./contracts.ts";
import {ServiceError} from "./review.ts";

export function address(root:string) {
  const parent=fs.realpathSync(root);
  const key=digest((process.platform==="win32"?parent.toLowerCase():parent)+"|"+os.userInfo().username).slice(0,32);
  return process.platform==="win32" ? "\\\\.\\pipe\\adept-"+key : path.join(os.tmpdir(),"adept-"+key+".sock");
}
export function entry(name:string) {
  const ext=import.meta.url.endsWith(".ts")?".ts":".mjs";
  return fileURLToPath(new URL("./"+name+ext,import.meta.url));
}
export function call(root:string,method:string,args:unknown[]=[]):Promise<any> {
  return new Promise((ok,fail)=>{
    let token:string;
    try {token=fs.readFileSync(path.join(root,".adept","session.key"),"utf8");}catch(e){fail(e);return;}
    const sock=net.createConnection(address(root));let buffer="";
    sock.setEncoding("utf8");
    sock.setTimeout(90000,()=>sock.destroy(Error("Local service timeout")));
    sock.on("error",fail);
    sock.on("connect",()=>sock.write(JSON.stringify({token,method,args})+"\n"));
    sock.on("data",chunk=>{buffer+=chunk;});
    sock.on("end",()=>{
      try {
        if(!buffer.endsWith("\n")) throw new ServiceError("TRANSPORT_ERROR","Connection closed before the service replied");
        const reply=JSON.parse(buffer);
        if(!reply.ok)throw new ServiceError(reply.failure?.code ?? "SERVICE_ERROR", reply.error, reply.failure?.details);
        ok(reply.value);
      }catch(e){fail(e);}
    });
  });
}
export async function ensure(root:string) {
  fs.mkdirSync(root,{recursive:true});
  try {await call(root,"ping");return;}catch(e){if(!["ENOENT","ECONNREFUSED"].includes((e as NodeJS.ErrnoException).code||""))throw e;}
  const launch=spawn(process.execPath,[entry("daemon"),path.resolve(root)],{detached:true,stdio:["ignore","ignore","ignore","ipc"],windowsHide:true,
      env:{...process.env,ELECTRON_RUN_AS_NODE:"1"}});
  let startupError="";launch.on("error",e=>{startupError=e.message;});
  launch.on("message",message=>{if(typeof message==="string")startupError=message;});
  launch.unref();launch.channel?.unref();
  for(let i=0;i<160;i++){
    if(startupError)throw Error(startupError);
    try{await call(root,"ping");return;}catch{await wait(50);}
  }
  throw Error("Could not open local service. Inspect the project journal or run the daemon in the foreground.");
}
