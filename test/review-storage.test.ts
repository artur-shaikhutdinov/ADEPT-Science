import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {DatabaseSync} from "node:sqlite";
import {Project} from "../src/storage.ts";
import {bindingId} from "../src/review.ts";

test("failed index write fences the writer until replay; receipt survives replay and later edits", t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"adept-review-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  execFileSync(process.execPath,[fileURLToPath(new URL("./crash-worker.ts",import.meta.url)),root]);
  let p=new Project(root);
  const cmd={projectId:p.projectId,requestId:"review",bindingId,candidate:"R1",decision:"Accepted",expectedAccepted:null,expectedTarget:p.target};
  const index=new DatabaseSync(path.join(p.dir,"index.sqlite"));
  try {
    index.exec("CREATE TRIGGER fail BEFORE UPDATE ON projection BEGIN SELECT RAISE(FAIL,'injected index failure'); END");
    assert.throws(()=>p.review(cmd),(err:any)=>err.failure?.code==="RECOVERY_REQUIRED");
    assert.throws(()=>p.review({...cmd,requestId:"other"}),(err:any)=>err.failure?.code==="RECOVERY_REQUIRED");
  } finally {p.close();}
  try {
    assert.equal(index.prepare("SELECT sequence FROM projection").get()?.sequence,3);
    assert.equal(index.prepare("SELECT COUNT(*) AS n FROM timeline").get()?.n,3);
    index.exec("DROP TRIGGER fail");
  } finally {index.close();}
  p=new Project(root);
  try {
    const receipt=p.receipt(p.projectId,cmd.requestId);
    assert.equal(receipt?.seq,4);
    p.commit({requestId:"change",type:"TargetChanged",data:{target:p.json({k:9})}});
    assert.deepEqual(p.review(cmd),receipt);
    assert.throws(()=>p.review({...cmd,decision:"Rejected"}),(err:any)=>err.failure?.code==="REQUEST_ID_REUSED");
    assert.throws(()=>p.review({...cmd,projectId:"wrong"}),(err:any)=>err.failure?.code==="PROJECT_MISMATCH");
    assert.equal(p.subscribe(p.projectId,4).events.length,1);
    assert.equal(p.receipt(p.projectId,"absent"),null);
  } finally {p.close();}
  const corrupt=path.join(root,".adept","events","000000000004.json");
  const record=JSON.parse(fs.readFileSync(corrupt,"utf8"));
  fs.writeFileSync(corrupt,JSON.stringify({...record,actor:"changed"}));
  assert.throws(()=>new Project(root),/000000000004.json.*checksum/);
});
