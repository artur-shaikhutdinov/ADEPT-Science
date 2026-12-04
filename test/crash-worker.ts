import { Project } from "../src/storage.ts";
const [root,fail]=process.argv.slice(2);
let ready=false;
const p=new Project(root, phase=>{if(ready && phase===fail) process.exit(73);});
const source=p.put(Buffer.from("dummy solver")), target=p.json({k:4}), environment=p.json({runtime:"test"});
const attempt="R1";
p.commit({requestId:"target",type:"TargetChanged",data:{target}});
ready=fail==="intent";
p.commit({requestId:"start",type:"RunRequested",data:{attempt,target,source,environment}});
ready=true;
p.finish("finish",{schema:1,attempt:{attemptId:attempt,inputRevision:target,source,environment},
 artifact:p.put(Buffer.from("<svg/>")),period:Math.PI,checks:[{name:"reference",criterion:"absolute error",observed:0,passed:true}]});
p.close();
