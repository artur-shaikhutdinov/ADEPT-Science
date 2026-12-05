import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {entry, call} from "../src/local.ts";

test("CLI preserves review and transport outcomes as JSON", async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"ADEPT квитанции "));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:20,retryDelay:50}));
  execFileSync(process.execPath,[fileURLToPath(new URL("./crash-worker.ts",import.meta.url)),root]);
  function cli(method:string, ...args:string[]) {
    const r=spawnSync(process.execPath,[entry("cli"),method,root,...args],{encoding:"utf8",timeout:20000});
    assert.ok(r.status===0 || r.status===1, r.stderr);
    return {status:r.status, value:JSON.parse(r.status===0?r.stdout:r.stderr)};
  }
  const state=cli("inspect").value;
  try {
    const receipt=cli("reject","R1",state.target,"null","review-1","calibration").value;
    assert.equal(receipt.seq,4);
    assert.equal(receipt.reason,"calibration");
    assert.deepEqual(cli("receipt","review-1").value,receipt);
    assert.equal(cli("accept","R1",state.target,"null","review-1").value.code,"REQUEST_ID_REUSED");
    const loser=cli("accept","R1",state.target,"null","other");
    assert.equal(loser.status,1);
    assert.equal(loser.value.code,"REVIEW_CONFLICT");
    assert.deepEqual(loser.value.details.review,receipt);
    assert.equal(cli("subscribe","3").value.events[0].eventId,receipt.eventId);
    assert.equal(cli("subscribe","4","wrong").value.code,"PROJECT_MISMATCH");
    assert.equal(cli("receipt","never").value,null);
    assert.equal(cli("subscribe","bad").value.code,"INVALID_REQUEST");
  } finally {await call(root,"shutdown");}
});
