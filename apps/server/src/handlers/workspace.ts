// The files, git state, terminals and output streams of an open project: `workspace.*`, `terminal.*`, `stream.*`.
import { randomUUID } from "node:crypto";
import { ServiceError, type TerminalDataEvent } from "../../../../packages/contracts/src/index.ts";
import { getGitStatus, getTurnDiff, listWorkspaceFiles, readWorkspaceFile } from "../workspace.ts";
import { unsubscribe, type ProjectHost, type UnmappedHandlers } from "./shared.ts";

export function workspaceHandlers(host: ProjectHost<"root" | "terminals" | "terminalSubs" | "streams">) {
  return {
    unmapped: {
      "workspace.files.list": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return { files: listWorkspaceFiles(rt.root, typeof p.dir === "string" ? p.dir : "") };
      },
      "workspace.files.read": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return readWorkspaceFile(rt.root, String(p.path || ""));
      },
      "workspace.git.status": ({ projectId }) => {
        const rt = host.requireProject(projectId);
        return getGitStatus(rt.root);
      },
      "workspace.diff.turn": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return getTurnDiff(rt.root, typeof p.path === "string" ? p.path : undefined);
      },

      // --- Interactive Terminal (V-05) ---
      "terminal.open": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.terminals.open({
          ...(typeof p.cwd === "string" ? { cwd: p.cwd } : {}),
          ...(typeof p.cols === "number" ? { cols: p.cols } : {}),
          ...(typeof p.rows === "number" ? { rows: p.rows } : {}),
        });
      },
      "terminal.list": ({ projectId }) => {
        const rt = host.requireProject(projectId);
        return { terminals: rt.terminals.list() };
      },
      "terminal.input": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.terminals.input(String(p.terminalId || ""), String(p.data ?? ""));
      },
      "terminal.resize": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.terminals.resize(String(p.terminalId || ""), Number(p.cols ?? 80), Number(p.rows ?? 24));
      },
      "terminal.close": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.terminals.close(String(p.terminalId || ""));
      },
      "terminal.subscribe": ({ conn, p, projectId }) => {
        const rt = host.requireProject(projectId);
        const filterTerm = typeof p.terminalId === "string" ? p.terminalId : null;
        const streamId = randomUUID();
        const fn = (ev: TerminalDataEvent) => {
          if (filterTerm && ev.terminalId !== filterTerm) return;
          conn.send({
            kind: "evt",
            streamId,
            topic: "terminal.data",
            seq: ev.seq,
            provisional: true,
            payload: ev,
          });
        };
        rt.terminalSubs.set(streamId, fn);
        conn.cleanups.set(streamId, () => rt.terminalSubs.delete(streamId));
        const initial = filterTerm ? rt.terminals.getBuffer(filterTerm) : { buffer: "", seq: 0 };
        return { streamId, ...initial };
      },
      "terminal.unsubscribe": call => unsubscribe(call.p, call),

      // --- Out-of-Journal StreamHub (T3 CommandOutputHub pattern) ---
      "stream.read": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        const sid = String(p.streamId || "");
        if (!sid) throw new ServiceError("INVALID_REQUEST", "streamId is required");
        return rt.streams.readTail(sid, typeof p.maxChars === "number" ? p.maxChars : 64 * 1024);
      },
      "stream.subscribe": ({ conn, p, projectId }) => {
        const rt = host.requireProject(projectId);
        const targetStream = String(p.streamId || "");
        if (!targetStream) throw new ServiceError("INVALID_REQUEST", "streamId is required");
        const subId = randomUUID();
        const unsub = rt.streams.subscribe(targetStream, ev => {
          conn.send({ kind: "evt", streamId: subId, topic: "stream.chunk", provisional: true, payload: ev });
        });
        conn.cleanups.set(subId, unsub);
        const initial = rt.streams.readTail(targetStream, typeof p.maxChars === "number" ? p.maxChars : 64 * 1024);
        return { subscriptionId: subId, ...initial };
      },
      "stream.unsubscribe": call => unsubscribe(call.p, call),
    } satisfies UnmappedHandlers,
  };
}
