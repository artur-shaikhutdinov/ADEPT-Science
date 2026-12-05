import * as fs from "node:fs";
import path from "node:path";
import net from "node:net";
import {randomBytes} from "node:crypto";
import {Project} from "./storage.ts";
import {address} from "./local.ts";
import {LogJobs} from "./jobs.ts";
import {demo} from "./science.ts";
import {provenance} from "./contracts.ts";
export function serve(root:string,p:Project) {
  const jobs=new LogJobs(p.dir);
  const token=randomBytes(32).toString("hex");
  const endpoint=address(root);
  if(process.platform!=="win32" && fs.existsSync(endpoint))fs.unlinkSync(endpoint);
  fs.writeFileSync(path.join(p.dir,"session.key"),token,{mode:0o600});
  fs.writeFileSync(path.join(p.dir,"endpoint"),endpoint,{mode:0o600});
  let busy=false;
  async function dispatch(method:string,a:any[]){
    switch(method){
      case "ping": return {pid:process.pid,rss:process.memoryUsage.rss()};
      case "notebook": {const trace=JSON.parse(fs.readFileSync(new URL("../fixtures/notebook.json",import.meta.url),"utf8"));return trace.map((e:any)=>({id:e.executionId,...provenance(trace,e.executionId)}));}
      case "inspect":return p.summary();
      case "evidence":{const e=p.evidence(a[0]);return {...e,svg:p.bytes(e.manifest.artifact).toString()};}
      case "demo":if(busy)throw Error("An experiment is already running");busy=true;try{return await demo(p);}finally{busy=false;}
      case "accept":case "reject":return p.commit({requestId:a[3],type:method==="accept"?"Accepted":"Rejected",data:{attempt:a[0],expectedTarget:a[1],expectedAccepted:a[2]==="null"?null:a[2]}});
      case "export":p.archive(a[0]);return {exported:a[0]};
      case "load":return jobs.start(...a.map(Number) as [number,number]);
      case "job":return jobs.status();
      case "lines":return jobs.lines(a[0],Number(a[1]),Number(a[2]??2000));
      case "cancel":return jobs.cancel(a[0]);
      case "shutdown":
        if(busy||["running","cancelling"].includes(jobs.status()?.state||""))throw Error("Active work must finish or be cancelled");
        setImmediate(()=>server.close(()=>{p.close();process.exit(0);}));return {stopping:true};
      default:throw Error("Unsupported service command");
    }
  }
  const server=net.createServer(sock=>{
    sock.setEncoding("utf8");sock.on("error",()=>{});let buf="";
    const read=async(data:string)=>{
      buf+=data;if(buf.length>65536){sock.destroy();return;}if(!buf.includes("\n"))return;
      sock.off("data",read);
      try {const r=JSON.parse(buf);if(r.token!==token||!Array.isArray(r.args))throw Error("Invalid client");
        const value=await dispatch(r.method,r.args);
        sock.end(JSON.stringify({ok:true,value})+"\n");
      }catch(e){sock.end(JSON.stringify({ok:false,error:(e as Error).message})+"\n");}
    };
    sock.on("data",read);
  });
  server.listen(endpoint,()=>{if(process.platform!=="win32")fs.chmodSync(endpoint,0o600);});
}
