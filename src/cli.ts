import path from "node:path";
import { Project } from "./storage.ts";
import { call, ensure } from "./local.ts";
import { failureOf, ServiceError } from "./review.ts";
import { ensureHost, HostClient } from "../apps/server/src/index.ts";

const [command, ...rest] = process.argv.slice(2);

async function runHostCommand(cmd: string, args: string[]) {
  if (cmd !== "host-shutdown") await ensureHost();
  const { client } = await HostClient.connect({ transport: "ipc", clientKind: "cli" });
  try {
    switch (cmd) {
      case "host-info":
        return await client.request("host.info");
      case "host-projects":
        return await client.request("host.projects.list");
      case "host-open":
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept host-open PROJECT");
        return await client.request("host.projects.open", { root: path.resolve(args[0]) });
      case "host-close":
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept host-close PROJECT_OR_ID");
        return await client.request("host.projects.close", { projectId: args[0] });
      case "host-inbox":
        return await client.request("host.inbox.list");
      case "host-shutdown":
        return await client.request("host.shutdown");
      case "harness-list":
        return await client.request("harness.catalog.list");
      case "harness-probe":
        return await client.request("harness.profile.probe", args[0] ? { profileId: args[0] } : {});
      case "harness-register": {
        let profile: unknown;
        try {
          profile = JSON.parse(args[0] || "");
        } catch {
          throw new ServiceError("INVALID_REQUEST", "Expected a JSON custom ACP profile");
        }
        return await client.request("harness.profile.register", { profile });
      }
      case "harness-remove":
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept harness-remove PROFILE_ID");
        return await client.request("harness.profile.remove", { profileId: args[0] });
      case "harness-turn": {
        const root = args[0];
        if (!root || !args[1]) throw new ServiceError("INVALID_REQUEST", "adept harness-turn PROJECT JSON");
        let payload: any;
        try {
          payload = JSON.parse(args[1]);
        } catch {
          throw new ServiceError("INVALID_REQUEST", "Expected a JSON turn payload");
        }
        const opened = await client.request("host.projects.open", { root: path.resolve(root) });
        let sessionId = payload.sessionId;
        if (!sessionId) {
          const started = await client.request(
            "harness.session.start",
            {
              profileId: payload.profileId,
              model: payload.model ?? null,
              permissionMode: payload.permissionMode,
              allowUnverifiedAuth: payload.allowUnverifiedAuth,
            },
            { projectId: opened.projectId },
          );
          sessionId = started.sessionId;
        }
        return await client.request(
          "harness.turn.send",
          {
            sessionId,
            prompt: payload.prompt,
            pinnedModel: payload.pinnedModel,
            awaitCompletion: true,
          },
          { projectId: opened.projectId },
        );
      }
      case "harness-approve": {
        const root = args[0];
        if (!root || !args[1]) throw new ServiceError("INVALID_REQUEST", "adept harness-approve PROJECT JSON");
        let payload: any;
        try {
          payload = JSON.parse(args[1]);
        } catch {
          throw new ServiceError("INVALID_REQUEST", "Expected a JSON approval payload");
        }
        const opened = await client.request("host.projects.open", { root: path.resolve(root) });
        return await client.request("harness.approval.decide", payload, { projectId: opened.projectId });
      }
      case "harness-cancel": {
        const [root, sessionId, turnId] = args;
        if (!root || !sessionId) {
          throw new ServiceError("INVALID_REQUEST", "adept harness-cancel PROJECT SESSION_ID [TURN_ID]");
        }
        const opened = await client.request("host.projects.open", { root: path.resolve(root) });
        return await client.request("harness.turn.cancel", { sessionId, turnId }, { projectId: opened.projectId });
      }
      case "harness-wire": {
        const [root, sessionId, afterSeq] = args;
        if (!root || !sessionId) {
          throw new ServiceError("INVALID_REQUEST", "adept harness-wire PROJECT SESSION_ID [AFTER_SEQ]");
        }
        const opened = await client.request("host.projects.open", { root: path.resolve(root) });
        return await client.request(
          "harness.wire.read",
          { sessionId, afterSeq: afterSeq ? Number(afterSeq) : 0 },
          { projectId: opened.projectId },
        );
      }
      case "graph-snapshot": {
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept graph-snapshot PROJECT");
        const opened = await client.request("host.projects.open", { root: path.resolve(args[0]) });
        return await client.request("graph.snapshot", {}, { projectId: opened.projectId });
      }
      case "graph-lineage": {
        const [root, nodeId] = args;
        if (!root || !nodeId) throw new ServiceError("INVALID_REQUEST", "adept graph-lineage PROJECT NODE_OR_BINDING");
        const opened = await client.request("host.projects.open", { root: path.resolve(root) });
        return await client.request("graph.lineage.get", { nodeId }, { projectId: opened.projectId });
      }
      case "graph-compare": {
        const [root, leftId, rightId] = args;
        if (!root || !leftId || !rightId) {
          throw new ServiceError("INVALID_REQUEST", "adept graph-compare PROJECT LEFT_ATTEMPT RIGHT_ATTEMPT");
        }
        const opened = await client.request("host.projects.open", { root: path.resolve(root) });
        return await client.request("graph.compare", { leftId, rightId }, { projectId: opened.projectId });
      }
      case "graph-evidence": {
        const [root, attemptId] = args;
        if (!root || !attemptId) throw new ServiceError("INVALID_REQUEST", "adept graph-evidence PROJECT ATTEMPT_ID");
        const opened = await client.request("host.projects.open", { root: path.resolve(root) });
        return await client.request("graph.evidence.get", { attemptId }, { projectId: opened.projectId });
      }
      case "science-oscillator": {
        const [root, jsonArg] = args;
        if (!root || !jsonArg) throw new ServiceError("INVALID_REQUEST", "adept science-oscillator PROJECT JSON");
        const payload = JSON.parse(jsonArg);
        const opened = await client.request("host.projects.open", { root: path.resolve(root) });
        return await client.request("science.oscillator.run", payload, { projectId: opened.projectId });
      }
      case "science-cas": {
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept science-cas JSON");
        return await client.request("science.cas.verify", JSON.parse(args[0]));
      }
      case "science-units": {
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept science-units JSON");
        return await client.request("science.units.check", JSON.parse(args[0]));
      }
      case "review-submit": {
        const [root, jsonArg] = args;
        if (!root || !jsonArg) throw new ServiceError("INVALID_REQUEST", "adept review-submit PROJECT JSON");
        const payload = JSON.parse(jsonArg);
        const opened = await client.request("host.projects.open", { root: path.resolve(root) });
        return await client.request(
          "review.submit",
          { ...payload, projectId: opened.projectId },
          { projectId: opened.projectId },
        );
      }
      case "review-record": {
        const [root, jsonArg] = args;
        if (!root || !jsonArg) throw new ServiceError("INVALID_REQUEST", "adept review-record PROJECT JSON");
        const payload = JSON.parse(jsonArg);
        const opened = await client.request("host.projects.open", { root: path.resolve(root) });
        return await client.request("review.record", payload, { projectId: opened.projectId });
      }
      case "objection-decide": {
        const [root, jsonArg] = args;
        if (!root || !jsonArg) throw new ServiceError("INVALID_REQUEST", "adept objection-decide PROJECT JSON");
        const payload = JSON.parse(jsonArg);
        const opened = await client.request("host.projects.open", { root: path.resolve(root) });
        return await client.request("review.objection.decide", payload, { projectId: opened.projectId });
      }
      default:
        throw new ServiceError("INVALID_REQUEST", "Unknown host command: " + cmd);
    }
  } finally {
    client.close();
  }
}

const HOST_COMMANDS = new Set([
  "host-info",
  "host-projects",
  "host-open",
  "host-close",
  "host-inbox",
  "host-shutdown",
  "harness-list",
  "harness-probe",
  "harness-register",
  "harness-remove",
  "harness-turn",
  "harness-approve",
  "harness-cancel",
  "harness-wire",
  "graph-snapshot",
  "graph-lineage",
  "graph-compare",
  "graph-evidence",
  "science-oscillator",
  "science-cas",
  "science-units",
  "review-submit",
  "review-record",
  "objection-decide",
]);

try {
  if (!command) throw Error("adept COMMAND [PROJECT] [ARGUMENTS]");
  if (HOST_COMMANDS.has(command)) {
    console.log(JSON.stringify(await runHostCommand(command, rest), null, 2));
  } else {
    const [root, ...args] = rest;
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
      if (!method) {
        throw Error(
          "Available commands: " +
            [...Object.keys(commandMap), ...HOST_COMMANDS, "restore"].join(", "),
        );
      }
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
  }
} catch (error) {
  console.error(JSON.stringify(failureOf(error, "TRANSPORT_ERROR")));
  process.exitCode = 1;
}
