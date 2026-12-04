import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {spawn,execFileSync} from "node:child_process";
import {setTimeout as pause} from "node:timers/promises";

const release=path.resolve("release");
const files=fs.readdirSync(release,{recursive:true}).map(String);
const platform=process.platform;
const exe=files.find(f=>platform==="win32"? /win[^/\\]*-unpacked[/\\]adept[- ]science\.exe$/i.test(f):
  platform==="darwin"?/\.app\/Contents\/MacOS\/[^/]+$/.test(f):/linux[^/]*-unpacked\/adept-science$/.test(f));
const installer=fs.readdirSync(release).find(f=>platform==="win32"?f.endsWith(".exe"):platform==="darwin"?f.endsWith(".dmg"):f.endsWith(".AppImage"));
if(!exe||!installer)throw Error("Package the desktop first. Missing executable or installer in release/.");
const executable=path.join(release,exe);
const cli=path.join(path.dirname(executable),platform==="darwin"?"../Resources":"resources","app","dist","cli.mjs");
const root=fs.mkdtempSync(path.join(os.tmpdir(),"ADEPT научный проект "));
const command=(project,method,...args)=>JSON.parse(execFileSync(executable,[cli,method,project,...args.map(String)],{
  env:{...process.env,ELECTRON_RUN_AS_NODE:"1"},encoding:"utf8",timeout:90000,maxBuffer:4*1024*1024,windowsHide:true}));
const projects=new Set();
const budgets={coldMedianMs:3000,idleMiB:350,installerMiB:200,inputP95Ms:100};
const report={sha:execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim(),os:os.platform()+" "+os.release(),
  architecture:os.arch(),cpu:os.cpus()[0].model,cores:os.cpus().length,ramMiB:Math.round(os.totalmem()/1048576),
  method:"Five new profiles/projects, process cold and filesystem cache retained. Hidden Chromium window with background throttling disabled. Idle working set after settling. Input.insertText to next renderer frame while consuming 100000 lines.",
  budgets,startups:[],idleSamples:[],inputSamples:[]};
async function launch(project,mode,index){
  const profile=path.join(root,"profile-"+index),file=path.join(root,"measurement-"+index+".json");
  fs.mkdirSync(profile,{recursive:true});projects.add(project);
  const start=Date.now();
  const child=spawn(executable,[],{env:{...process.env,ADEPT_PROJECT:project,ADEPT_PROFILE:profile,ADEPT_PROBE_FILE:file,ADEPT_PROBE_MODE:mode},
    stdio:["ignore","ignore","pipe"],windowsHide:true});
  let diagnostics="";child.stderr.on("data",data=>{diagnostics=(diagnostics+data).slice(-3000);});
  let timedOut=false;
  const timeout=setTimeout(()=>{timedOut=true;child.kill();},45000);
  let exit;
  try {exit=await new Promise((ok,fail)=>{child.on("error",fail);child.on("exit",(code,signal)=>ok({code,signal}));});}finally{clearTimeout(timeout);}
  if(!fs.existsSync(file))throw Error("Desktop probe "+mode+" failed: "+JSON.stringify({exe,exit,timedOut})+" "+diagnostics);
  const data=JSON.parse(fs.readFileSync(file,"utf8"));
  if(data.error)throw Error(data.error);
  if(exit.code!==0)throw Error("Unexpected desktop exit "+JSON.stringify(exit));
  return {...data,elapsed:data.ready-start};
}
try{
  for(let i=0;i<5;i++){
    const project=path.join(root,"cold-"+i);
    const r=await launch(project,"startup",i);
    report.startups.push(r.elapsed);
    report.idleSamples.push((r.metrics.reduce((v,m)=>v+m.kib,0)*1024+r.daemon.rss)/1048576);
    command(project,"shutdown");projects.delete(project);
  }
  const original=path.join(root,"original"),project=path.join(root,"restored"),archive=path.join(root,"portable.json");
  projects.add(original);
  const history=command(original,"demo");
  command(original,"export",archive);
  // Restore prints no response, so run this offline command directly.
  execFileSync(executable,[cli,"restore",project,archive],{env:{...process.env,ELECTRON_RUN_AS_NODE:"1"},windowsHide:true});
  assert.deepEqual(command(project,"inspect"),history);
  const evidence=command(project,"evidence","R2");
  const inspected=await launch(project,"science","science");
  assert.deepEqual(inspected.review.execution,evidence.manifest.attempt);
  for(const field of ["input","source","environment","svg"])assert.deepEqual(inspected.review[field],evidence[field]);
  assert.deepEqual(inspected.review.checks,evidence.manifest.checks.map(c=>c.name+" · "+(c.passed?"Passed":"Failed")));
  report.review={sequence:history.sequence,accepted:history.accepted,figure:evidence.manifest.artifact,execution:inspected.review.execution};
  const first=await launch(project,"load",5);
  const j=command(project,"job");assert.equal(j.id,first.job.id);assert.equal(j.state,"running");
  assert.equal(command(project,"ping").pid,first.daemon.pid);
  const part=command(project,"lines",j.id,first.cursor,1000);
  part.lines.forEach((line,i)=>assert.equal(line,String(first.cursor+i).padStart(6,"0")));
  const second=await launch(project,"reconnect",6);
  assert.equal(second.daemon.pid,first.daemon.pid);assert.equal(second.job.id,j.id);assert.equal(second.cursor,100000);
  assert.equal(second.history,command(project,"inspect").sequence);
  report.inputSamples=first.samples;report.reconnected={beforeClose:first.cursor,cliNext:part.next,afterReopen:second.cursor,servicePid:first.daemon.pid};
  const quantile=(v,f)=>v.slice().sort((a,b)=>a-b)[Math.ceil(v.length*f)-1];
  report.observed={coldMedianMs:quantile(report.startups,.5),idleMiB:Math.max(...report.idleSamples),
    installerMiB:fs.statSync(path.join(release,installer)).size/1048576,inputP95Ms:quantile(first.samples,.95)};
  report.exceeded=Object.keys(budgets).filter(k=>report.observed[k]>budgets[k]);
  console.log(JSON.stringify({observed:report.observed,exceeded:report.exceeded}));
  if(report.exceeded.length)process.exitCode=2;
} catch(e){report.error=e.message;console.error(e);process.exitCode=1;}
finally{
  fs.writeFileSync(path.join(release,"p0-measurements.json"),JSON.stringify(report,null,2));
  for(const project of projects){
    try{const j=command(project,"job");if(j?.state==="running"){command(project,"cancel",j.id);await pause(400);}command(project,"shutdown");}catch{}
  }
  await pause(200);
  fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:150});
}
