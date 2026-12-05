import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {setTimeout as wait} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {call,ensure} from "../src/local.ts";

for(const point of ["intent","object","event","index","ack"]){
  test("service death before client acknowledgement at "+point,async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"ADEPT обрыв "));
    const runner=fileURLToPath(new URL("./serve-crash.ts",import.meta.url));
    const child=spawn(process.execPath,[runner,root,point],{stdio:"ignore",windowsHide:true});
    const died=once(child,"exit");
    let recovered=false;
    try{
      let connected=false;
      for(let n=0;n<200&&!connected;n++){
        try{connected=(await call(root,"ping")).pid===child.pid;}catch{await wait(30);}
      }
      assert.ok(connected,"service started");
      await assert.rejects(call(root,"demo"));
      assert.equal((await died)[0],73);
      await ensure(root);recovered=true;
      const h=await call(root,"inspect"),incomplete=point==="intent"||point==="object";
      assert.equal(h.attempts.length,1);
      assert.equal(h.attempts[0].execution,incomplete?"incomplete":"complete");
      if(incomplete){
        await assert.rejects(call(root,"demo"),/Interrupted attempt/);
        assert.deepEqual(await call(root,"inspect"),h);
      }else if(point==="ack"){
        const replay=await call(root,"demo");
        assert.equal(replay.sequence,10);
        assert.equal(replay.accepted,"R1");
        assert.equal(replay.attempts[0].artifact,h.attempts[0].artifact);
        assert.deepEqual(replay,await call(root,"demo"));
      }
    }finally{
      if(child.exitCode===null&&child.signalCode===null){child.kill();await died;}
      if(recovered)await call(root,"shutdown");
      fs.rmSync(root,{recursive:true,force:true,maxRetries:15,retryDelay:60});
    }
  });
}
