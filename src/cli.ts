import { Project } from "./storage.ts";
import { demo } from "./science.ts";
const [command,root,...args]=process.argv.slice(2);
if (!root) {console.error("adept <demo|inspect|evidence|accept|reject|export|restore> PROJECT [ARGUMENTS]");process.exit(2);}
try {
  if(command==="restore") Project.restore(args[0],root);
  else {
    const project=new Project(root);
    try {
      let response;
      switch(command) {
        case "demo": response=demo(project);break;
        case "inspect": response=project.summary();break;
        case "evidence": response=project.evidence(args[0]);break;
        case "export": project.archive(args[0]);break;
        case "accept": case "reject": {
          const [attempt,expectedTarget,expectedAccepted,requestId]=args;
          if(!attempt || !expectedTarget || !expectedAccepted || !requestId) throw Error("Supply ATTEMPT EXPECTED_TARGET PRIOR_ACCEPTED_OR_null REQUEST_ID");
          response=project.commit({requestId,type:command==="accept"?"Accepted":"Rejected",data:{attempt,expectedTarget,expectedAccepted:expectedAccepted==="null"?null:expectedAccepted}});
          break;
        }
        default: throw Error("Unknown command");
      }
      if(response) console.log(JSON.stringify(response,null,2));
    } finally {project.close();}
  }
} catch(error) {console.error((error as Error).message);process.exitCode=1;}
