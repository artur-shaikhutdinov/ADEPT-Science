import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFileSync,spawn} from "node:child_process";
import {once} from "node:events";
import {DatabaseSync} from "node:sqlite";
import {Project} from "../src/storage.ts";
import {demo} from "../src/science.ts";
import {call,ensure} from "../src/local.ts";
import {cli,desktop,relay,until} from "./desktop-fixture.ts";

const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"ADEPT V01 проект "));
const archive=path.join(tmp,"baseline.json");
const report={sha:execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim(),os:os.platform(),
  cases:[] as Record<string,unknown>[]};
const output=path.resolve("release/v01-decisions.json");
const record=(value:Record<string,unknown>)=>{report.cases.push(value);console.log(JSON.stringify(value));};
type Screen=Awaited<ReturnType<typeof desktop>>;
type Relay=Awaited<ReturnType<typeof relay>>;
async function scenario(name:string,run:(s:{backend:string;front:string;wire:Relay;screen:()=>Screen;
  reopen:()=>Promise<void>;close:()=>Promise<void>;exited:Promise<any[]>|undefined})=>Promise<void>){
  const base=fs.mkdtempSync(path.join(tmp,"case-"));
  const backend=path.join(base,"project"),front=path.join(base,"client"),profile=path.join(base,"profile");
  Project.restore(archive,backend);
  let exited:Promise<any[]>|undefined;
  if(name==="writer-crash"){
    const worker=spawn(process.execPath,["test/serve-crash.ts",backend,"event","Accepted"],{stdio:"inherit",windowsHide:true});
    exited=once(worker,"exit");
    await until(async()=>{try{return (await call(backend,"ping")).pid;}catch{return null;}},pid=>pid===worker.pid,"crash writer");
  }else await ensure(backend);
  const wire=await relay(front,backend);
  let window:Screen|undefined;
  async function close(){if(window){await window.close();window=undefined;}}
  async function reopen(){await close();window=await desktop(profile,front,base);}
  try{
    await reopen();
    await window!.state(s=>s.sequence==="Event 10" && s.canAccept,"review visible");
    await run({backend,front,wire,screen:()=>window!,reopen,close,exited});
    console.log("PASS "+name);
  }finally{
    await close();await wire.close();
    try{await call(backend,"shutdown");}catch{}
  }
}
async function race(order:string){
  await scenario(order,async({front,wire,screen})=>{
    const h=(await cli(front,"inspect")).value;
    assert.equal(h.sequence,10);
    const gates={review:Promise.withResolvers<void>(),reject:Promise.withResolvers<void>()};
    const arrived=new Set<string>();
    let uiID="";
    wire.hooks.before=async r=>{
      if(r.method==="review" || r.method==="reject"){
        arrived.add(r.method);
        if(r.method==="review")uiID=r.args[0].requestId;
        await gates[r.method].promise;
      }
      return true;
    };
    try{
      await screen().run("accept");
      const rejection=cli(front,"reject","R2",h.target,"R1","cli-reject","independent review");
      await until(async()=>arrived.size,n=>n===2,"both commands at barrier");
      if(order==="ui-first"){
        gates.review.resolve();
        await until(async()=>await call(front,"receipt",[uiID]),Boolean,"desktop commit");
      }else if(order==="cli-first"){gates.reject.resolve();assert.equal((await rejection).status,0);}
      gates.review.resolve();gates.reject.resolve();
      const cliOutcome=await rejection;
      const uiWon=cliOutcome.status===1;
      if(order!=="simultaneous")assert.equal(uiWon,order==="ui-first");
      const uiOutcome=await screen().state(s=>s.sequence==="Event 11" && (uiWon?s.status.some(t=>t.includes("R2 accepted")):s.alert?.includes("REVIEW_CONFLICT")),"desktop outcome");
      if(uiWon)assert.equal(cliOutcome.value.code,"REVIEW_CONFLICT");
      const end=(await cli(front,"inspect")).value;
      assert.equal(end.sequence,11);assert.equal(end.accepted,uiWon?"R2":"R1");
      const r=end.attempts.find(a=>a.id==="R2").receipt;
      assert.equal(r.decision,uiWon?"Accepted":"Rejected");assert.ok(r.actor);
      assert.equal(uiOutcome.cards,3);
      assert.equal((await call(front,"subscribe",[10])).events.length,1);
      record({scenario:order,receipt:r,cli:cliOutcome,desktop:uiWon?uiOutcome.status:uiOutcome.alert});
    }finally{gates.review.resolve();gates.reject.resolve();}
  });
}
async function loss(mode:"before"|"after"|"changed"){
  await scenario("loss-"+mode,async({front,wire,screen,close,reopen})=>{
    let id="",sent=0;
    wire.hooks.before=async r=>{
      if(r.method==="review"){sent++;id=r.args[0].requestId;return mode==="after";}
      return r.method!=="receipt";
    };
    wire.hooks.after=async r=>r.method!=="review";
    await screen().run("accept");
    await until(async()=>sent,n=>n===1,"original send");
    const sequence=mode==="after"?11:10;
    await until(async()=>(await cli(front,"inspect")).value.sequence,n=>n===sequence,"delivery outcome");
    await close();
    wire.hooks.before=async r=>{if(r.method==="review"){assert.equal(r.args[0].requestId,id);sent++;}return true;};
    wire.hooks.after=async()=>true;
    const state=(await cli(front,"inspect")).value;
    if(mode==="changed")assert.equal((await cli(front,"reject","R2",state.target,"R1","other-decision")).status,0);
    await reopen();
    if(mode==="after"){
      await screen().state(s=>s.status.some(t=>t.includes("R2 accepted")) && !s.pending,"recovered receipt");
      assert.equal(sent,1);
      const original=(await cli(front,"receipt",id)).value;
      assert.deepEqual((await cli(front,"accept","R2",state.target,"R1",id)).value,original);
    }else{
      await screen().state(s=>s.pending?.includes(id),"explicit retry offered");
      assert.equal(sent,1);
      assert.equal((await cli(front,"inspect")).value.sequence,mode==="changed"?11:10);
      await screen().run("retry");
      await screen().state(s=>!s.pending && (mode==="changed"?s.alert?.includes("REVIEW_CONFLICT"):s.status.some(t=>t.includes("R2 accepted"))),"retried decision");
      assert.equal(sent,2);
    }
    const end=(await cli(front,"inspect")).value;
    assert.equal(end.sequence,11);assert.equal(end.accepted,mode==="changed"?"R1":"R2");
    record({scenario:"loss-"+mode,requestId:id,desktopSends:sent,sequence:end.sequence,accepted:end.accepted});
  });
}
try{
  const project=new Project(path.join(tmp,"source"));
  try{assert.equal((await demo(project)).sequence,10);project.archive(archive);}finally{project.close();}
  for(const order of ["ui-first","cli-first","simultaneous"])await race(order);
  for(const mode of ["before","after","changed"] as const)await loss(mode);
  await scenario("writer-crash",async({front,backend,screen,exited})=>{
    await screen().run("accept");assert.equal((await exited!)[0],73);
    const index=new DatabaseSync(path.join(backend,".adept","index.sqlite"),{readOnly:true});
    try{assert.equal(index.prepare("SELECT sequence FROM projection").get()?.sequence,10);}finally{index.close();}
    const segPath=path.join(backend,".adept","events","seg-000001.ndjson");
    assert.ok(fs.existsSync(segPath));
    assert.equal(fs.readFileSync(segPath,"utf8").trimEnd().split("\n").length,11);
    await ensure(backend);
    const h=(await cli(front,"inspect")).value;
    const r=h.attempts.find(a=>a.id==="R2").receipt;
    assert.equal(h.sequence,11);assert.equal(h.accepted,"R2");
    assert.deepEqual((await cli(front,"receipt",r.requestId)).value,r);
    await screen().state(s=>s.sequence==="Event 11"&&s.card?.includes("Published")&&s.status.some(t=>t.includes("R2 accepted")),"desktop recovered after writer crash");
    record({scenario:"writer-crash",projectionBefore:10,sequence:h.sequence,receipt:r});
  });
  await scenario("reconnect",async({front,wire,screen})=>{
    let offline=true;const seen:number[]=[];
    wire.hooks.before=async r=>r.method!=="subscribe"||!offline;
    await screen().state(s=>s.status.some(t=>t.includes("Reconnecting")),"window offline");
    const h=(await cli(front,"inspect")).value;
    assert.equal((await cli(front,"accept","unit-error",h.target,"R1","invalid")).value.code,"CANDIDATE_INELIGIBLE");
    const r=(await cli(front,"reject","R2",h.target,"R1","offline-decision")).value;
    wire.hooks.before=async f=>{if(f.method==="subscribe")seen.push(f.args[0]);return true;};offline=false;
    await screen().state(s=>s.sequence==="Event 11"&&s.card?.includes("Rejected"),"missed decision replayed");
    await until(async()=>seen.filter(n=>n===11).length,n=>n>=2,"resumed cursor");
    assert.equal(seen.filter(n=>n===10).length,1);
    assert.equal((await cli(front,"subscribe","11")).value.events.length,0);
    record({scenario:"reconnect",receipt:r,observedCursors:seen.slice(0,4)});
  });
}finally{
  fs.mkdirSync(path.dirname(output),{recursive:true});fs.writeFileSync(output,JSON.stringify(report,null,2));
  fs.rmSync(tmp,{recursive:true,force:true,maxRetries:30,retryDelay:100});
}
