import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Project } from "./storage.ts";
export const solverFile=fileURLToPath(new URL("../science/oscillator.py",import.meta.url));
export const caseFile=fileURLToPath(new URL("../fixtures/oscillator.json",import.meta.url));

function python(source: string, input: unknown) {
  const result=spawnSync(process.env.ADEPT_PYTHON || "python",["-I","-X","utf8","-c",source],
    {input:JSON.stringify(input),encoding:"utf8",timeout:60000,maxBuffer:2*1024*1024,windowsHide:true});
  if(result.error || result.status!==0) throw Error(result.error?.message || result.stderr.trim() || "Scientific worker failed");
  return JSON.parse(result.stdout);
}
export function oscillator(p: Project, id: string, stiffness: number, seedError=false) {
  const caseData={...JSON.parse(fs.readFileSync(caseFile,"utf8")),stiffnessNm:stiffness,seedUnitError:seedError};
  const source=p.put(fs.readFileSync(solverFile)), target=p.json(caseData);
  const frozen=p.bytes(source).toString();
  const environment=p.json(python(frozen,{environment:true}));
  p.commit({requestId:id+"/target",type:"TargetChanged",data:{target}});
  const fresh=!p.jobs.has(id);
  p.commit({requestId:id+"/start",type:"RunRequested",data:{attempt:id,target,source,environment}});
  if(p.results.has(id)) return p.evidence(id);
  if(!fresh) throw Error("Interrupted attempt. Inspect it and use a new attempt ID to rerun.");
  const out=python(frozen,JSON.parse(p.bytes(target).toString()));
  p.finish(id+"/finish",{schema:1,attempt:{attemptId:id,inputRevision:target,source,environment},
    artifact:p.put(Buffer.from(out.svg)),period:out.period,checks:out.checks});
  return p.evidence(id);
}
export function demo(p: Project) {
  oscillator(p,"R1",4);
  p.commit({requestId:"publish-R1",type:"Accepted",data:{attempt:"R1",expectedTarget:p.results.get("R1")!.attempt.inputRevision,expectedAccepted:null}});
  oscillator(p,"unit-error",4,true);
  oscillator(p,"R2",9);
  return p.summary();
}
