import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {setTimeout as pause} from "node:timers/promises";
import {ensure,call,entry} from "../src/local.ts";
function alive(pid:number){
  try{process.kill(pid,0);if(process.platform==="linux" && /\) Z /.test(fs.readFileSync("/proc/"+pid+"/stat","utf8")))return false;return true;}catch{return false;}
}
test("independent clients replay 100,000 exact lines and cancel the worker and grandchild",async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"Проект P0 "));
  let service=0;
  try {
    await ensure(root);service=(await call(root,"ping")).pid;
    const cli=(...args:string[])=>JSON.parse(execFileSync(process.execPath,[entry("cli"),args[0],root,...args.slice(1)],{encoding:"utf8"}));
    assert.equal(cli("ping").pid,service);
    const first=await call(root,"load",[100000,1]);
    assert.equal(cli("job").id,first.id);
    let cursor=0;
    for(let n=0;n<400&&cursor<100000;n++){
      const page=await call(root,"lines",[first.id,cursor,5000]);
      for(const value of page.lines)assert.equal(value,String(cursor++).padStart(6,"0"));
      await pause(10);
    }
    assert.equal(cursor,100000);
    for(let n=0;n<100&&(await call(root,"job")).state==="running";n++)await pause(20);
    assert.equal(cli("job").state,"completed");
    const second=cli("load","100000","50");let job;
    for(let n=0;n<100;n++){job=await call(root,"job");if(job.grandchild)break;await pause(20);}
    assert.ok(job.grandchild && alive(job.grandchild));assert.ok(alive(job.pid));
    cli("cancel",second.id);
    for(let n=0;n<150 && (alive(job.pid)||alive(job.grandchild));n++)await pause(20);
    assert.ok(!alive(job.pid)&&!alive(job.grandchild));
    assert.equal(cli("job").state,"cancelled");
  }finally{
    if(service){await call(root,"shutdown");for(let n=0;n<100&&alive(service);n++)await pause(30);}
    fs.rmSync(root,{recursive:true,force:true});
  }
});
