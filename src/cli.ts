import path from "node:path";
import { Project } from "./storage.ts";
import { call, ensure } from "./local.ts";
import {failureOf, ServiceError} from "./review.ts";
const [command, root, ...args] = process.argv.slice(2);
try {
  if (!root) throw Error("adept COMMAND PROJECT [ARGUMENTS]");
  if (command === "restore") {
    Project.restore(args[0],root);
  } else {
    const commands = ["ping","demo","inspect","notebook","evidence","export","accept","reject","review","receipt","subscribe","load","job","lines","cancel","shutdown"];
    if (!commands.includes(command)) throw Error("Available commands: " + commands.join(", ") + ", restore");
    if (command === "export") args[0] = path.resolve(args[0]);
    if (command !== "shutdown") await ensure(root);
    let params: unknown[] = args;
    if (command === "review") {
      try {params=[JSON.parse(args[0])];} catch {throw new ServiceError("INVALID_REQUEST","Expected a JSON review command");}
    }
    if (command === "subscribe") params=[/^\d+$/.test(args[0])?Number(args[0]):-1,...args.slice(1)];
    console.log(JSON.stringify(await call(root,command,params),null,2));
  }
} catch (error) { console.error(JSON.stringify(failureOf(error,"TRANSPORT_ERROR"))); process.exitCode=1; }
