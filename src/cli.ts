import path from "node:path";
import { Project } from "./storage.ts";
import { call, ensure } from "./local.ts";
const [command, root, ...args] = process.argv.slice(2);
try {
  if (!root) throw Error("adept COMMAND PROJECT [ARGUMENTS]");
  if (command === "restore") {
    Project.restore(args[0],root);
  } else {
    const commands = ["ping","demo","inspect","notebook","evidence","export","accept","reject","load","job","lines","cancel","shutdown"];
    if (!commands.includes(command)) throw Error("Available commands: " + commands.join(", ") + ", restore");
    if (command === "export") args[0] = path.resolve(args[0]);
    if (command !== "shutdown") await ensure(root);
    console.log(JSON.stringify(await call(root,command,args),null,2));
  }
} catch (error) { console.error((error as Error).message); process.exitCode=1; }
