import {Project} from "../src/storage.ts";
import {serve} from "../src/service.ts";
const [root,point]=process.argv.slice(2);
const project=new Project(root,(phase,kind)=>{
  if(phase===point && kind===(point==="intent"?"RunRequested":"ResultCommitted")) process.exit(73);
});
serve(root,project);
