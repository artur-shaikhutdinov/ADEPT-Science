import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {Project} from "../packages/storage/src/index.ts";
import {runOscillatorWorkflow} from "../packages/science/src/worker.ts";
import {paperRpc,snapshotEvidence} from "../apps/server/src/paper.ts";
import {paperInbox} from "../apps/server/src/paperInbox.ts";
import {storeSnapshot,snapshotInput} from "../apps/server/src/comparisonSnapshot.ts";

test("Linked comparisons require open, current sources while historical reports stay frozen",async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"adept-linked-ab-"));
  const owner=new Project(path.join(root,"a"));
  const peer=new Project(path.join(root,"b"));
  t.after(()=>{owner.close();peer.close();fs.rmSync(root,{recursive:true,force:true});});
  const projects=[owner,peer];
  for(const p of projects){
    await runOscillatorWorkflow(p,{attemptId:"R1",stiffnessNm:p===owner?4:9});
    p.commit({type:"Accepted",requestId:"accept",data:{attempt:"R1",expectedTarget:p.target,expectedAccepted:p.accepted}});
  }
  const evidence=projects.map(p=>snapshotEvidence(p,{attemptId:"R1",artifactId:"period"}));
  const refs=evidence.map(({binding:b},i)=>({attemptId:b.attemptId,artifactId:b.artifactId,
    inputRevision:b.inputRevision,kind:b.kind,projectId:projects[i].projectId,digest:b.artifactDigest}));
  const {snapshotId}=storeSnapshot(owner,"capture",snapshotInput.parse({refs}),{
    ownerProjectId:owner.projectId,allowed:true,refs,evidence,quantity:{unitsCompatible:true,delta:2*Math.PI/3-Math.PI,deltaUnit:"s"}});
  let open=true;
  const resolve=(id:string)=>open && peer.projectId===id ? peer:undefined;
  const view=(manuscriptId:string)=>paperRpc(owner,"manuscript.validate",{manuscriptId},undefined,undefined,undefined,resolve);
  for(const mode of ["comparison-current","comparison"]){
    paperRpc(owner,"manuscript.document.create",{manuscriptId:mode,expectedRevision:0,
      document:{title:"A/B",text:"{{"+mode+":"+snapshotId+"}}",language:"en"}},mode);
    assert.equal(view(mode).allowed,true);
  }
  const live=()=>view("comparison-current");
  const history=()=>view("comparison");
  const exportCurrent=()=>paperRpc(owner,"manuscript.export.source",{manuscriptId:"comparison-current",
    baseDigest:live().baseDigest,expectedRevision:1,format:"md",mode:"final"},undefined,undefined,undefined,resolve);
  assert.match(exportCurrent().content,/Linked A\/B/);
  const frozen=history().rendered;
  assert.match(frozen,/Historical A\/B/);
  assert.equal(paperInbox(owner,resolve,"open").length,0);
  open=false;
  assert.equal(live().issues[0].code,"MISSING_SOURCE");
  assert.throws(exportCurrent,/Unresolved/);
  assert.equal(paperInbox(owner,resolve,"closed").length,1);
  assert.equal(history().allowed,true);
  open=true;
  assert.equal(live().allowed,true);
  await runOscillatorWorkflow(peer,{attemptId:"R2",stiffnessNm:16});
  assert.equal(live().allowed,false);
  assert.throws(exportCurrent,/Unresolved/);
  peer.commit({type:"Accepted",requestId:"next",data:{attempt:"R2",expectedTarget:peer.target,expectedAccepted:peer.accepted}});
  assert.equal(live().issues[0].code,"UPDATE_AVAILABLE");
  assert.equal(history().rendered,frozen);
  assert.equal(history().allowed,true);
});
