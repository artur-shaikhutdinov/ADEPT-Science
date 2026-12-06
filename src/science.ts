import * as fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { Project } from "./storage.ts";

function resolveAsset(relFromRoot: string): string {
  const candidates = [
    fileURLToPath(new URL("../" + relFromRoot, import.meta.url)),
    path.resolve(process.cwd(), relFromRoot),
  ];
  return candidates.find(p => fs.existsSync(p)) ?? candidates[0];
}

export const solverFile = resolveAsset("science/oscillator.py");
export const caseFile = resolveAsset("fixtures/oscillator.json");

const runPython = promisify(execFile);
async function python(source: string, input: unknown) {
  const proc = runPython(process.env.ADEPT_PYTHON || "python", ["-I","-X","utf8","-c", source],
    {encoding:"utf8", timeout:60000, maxBuffer:2*1024*1024, windowsHide:true});
  proc.child.stdin?.on("error", () => {});
  proc.child.stdin?.end(JSON.stringify(input));
  return JSON.parse((await proc).stdout);
}
export async function oscillator(p: Project, id: string, stiffness: number, seedError=false) {
  const caseData={...JSON.parse(fs.readFileSync(caseFile,"utf8")),stiffnessNm:stiffness,seedUnitError:seedError};
  const source=p.put(fs.readFileSync(solverFile)), target=p.json(caseData);
  const frozen=p.bytes(source).toString();
  const environment=p.json(await python(frozen,{environment:true}));
  p.commit({requestId:id+"/target",type:"TargetChanged",data:{target}});
  const fresh=!p.jobs.has(id);
  p.commit({requestId:id+"/start",type:"RunRequested",data:{attempt:id,target,source,environment}});
  if(p.results.has(id)) return p.evidence(id);
  if(!fresh) throw Error("Interrupted attempt. Inspect it and use a new attempt ID to rerun.");
  const out=await python(frozen,JSON.parse(p.bytes(target).toString()));
  p.finish(id+"/finish",{schema:1,attempt:{attemptId:id,inputRevision:target,source,environment},
    artifact:p.put(Buffer.from(out.svg)),period:out.period,checks:out.checks});
  return p.evidence(id);
}
export async function demo(p: Project) {
  await oscillator(p,"R1",4);
  p.commit({requestId:"publish-R1",type:"Accepted",data:{attempt:"R1",expectedTarget:p.results.get("R1")!.attempt.inputRevision,expectedAccepted:null}});
  await oscillator(p,"unit-error",4,true);
  await oscillator(p,"R2",9);
  return p.summary();
}
