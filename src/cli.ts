import path from "node:path";
import { Project } from "./storage.ts";
import { call, ensure } from "./local.ts";
import { failureOf, ServiceError } from "./review.ts";

const [command, root, ...args] = process.argv.slice(2);
try {
  if (!root) throw Error("adept COMMAND PROJECT [ARGUMENTS]");
  if (command === "restore") {
    Project.restore(args[0], root);
  } else {
    const commandMap: Record<string, string> = {
      ping: "ping",
      demo: "demo",
      inspect: "inspect",
      verify: "verify",
      notebook: "notebook",
      evidence: "evidence",
      export: "export",
      accept: "accept",
      reject: "reject",
      review: "review",
      receipt: "receipt",
      subscribe: "subscribe",
      "sandbox-probe": "sandbox.probe",
      run: "run.start",
      "run-status": "run.status",
      "run-logs": "run.logs",
      "run-cancel": "run.cancel",
      load: "load",
      job: "job",
      lines: "lines",
      cancel: "cancel",
      shutdown: "shutdown",
    };
    const method = commandMap[command];
    if (!method) throw Error("Available commands: " + Object.keys(commandMap).join(", ") + ", restore");
    if (command === "export") args[0] = path.resolve(args[0]);
    if (command !== "shutdown") await ensure(root);
    let params: unknown[] = args;
    if (command === "review") {
      try {
        params = [JSON.parse(args[0])];
      } catch {
        throw new ServiceError("INVALID_REQUEST", "Expected a JSON review command");
      }
    } else if (command === "run") {
      try {
        params = [JSON.parse(args[0]), ...(args[1] ? [path.resolve(args[1])] : [])];
      } catch {
        throw new ServiceError("INVALID_REQUEST", "Expected a JSON script run specification");
      }
    } else if (command === "subscribe") {
      params = [/^\d+$/.test(args[0]) ? Number(args[0]) : -1, ...args.slice(1)];
    } else if (command === "run-logs") {
      params = [
        args[0],
        args[1] || "stdout",
        args[2] !== undefined ? Number(args[2]) : 0,
        args[3] !== undefined ? Number(args[3]) : 65536,
      ];
    }
    console.log(JSON.stringify(await call(root, method, params), null, 2));
  }
} catch (error) {
  console.error(JSON.stringify(failureOf(error, "TRANSPORT_ERROR")));
  process.exitCode = 1;
}
