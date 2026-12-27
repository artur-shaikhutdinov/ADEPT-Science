// The files, git state, terminals and output streams of an open project: `workspace.*`, `terminal.*`, `stream.*`.
import { randomUUID } from "node:crypto";
import type { TerminalDataEvent } from "../../../../packages/contracts/src/index.ts";
import type { GitSandboxProbeResult } from "../../../../packages/execution/src/index.ts";
import { getGitStatus, getTurnDiff, listWorkspaceFiles, readWorkspaceFile } from "../workspace.ts";
import { unsubscribe, type ProjectHost, type RpcHandlers } from "./shared.ts";

export type WorkspaceHost = ProjectHost<"root" | "trusted" | "terminals" | "terminalSubs" | "streams"> & {
  gitSandboxProbe?: () => GitSandboxProbeResult;
};

export function workspaceHandlers(host: WorkspaceHost) {
  const gitOptions = (trusted: boolean) => ({
    sandbox: trusted ? ("off" as const) : ("required" as const),
    ...(host.gitSandboxProbe ? { sandboxProbe: host.gitSandboxProbe } : {}),
  });
  return {
    mapped: {
      "workspace.files.list": ({ projectId, dir }) => {
        const rt = host.requireProject(projectId);
        return { files: listWorkspaceFiles(rt.root, dir ?? "") };
      },
      "workspace.files.read": ({ projectId, path }) => readWorkspaceFile(host.requireProject(projectId).root, path),
      "workspace.git.status": ({ projectId }) => {
        const rt = host.requireProject(projectId);
        return getGitStatus(rt.root, gitOptions(rt.trusted));
      },
      "workspace.diff.turn": ({ projectId, path }) => {
        const rt = host.requireProject(projectId);
        return getTurnDiff(rt.root, path ?? undefined, gitOptions(rt.trusted));
      },

      // --- Interactive Terminal (V-05) ---
      "terminal.open": ({ projectId, cwd, cols, rows }) =>
        host
          .requireProject(projectId)
          .terminals.open({ cwd: cwd ?? undefined, cols: cols ?? undefined, rows: rows ?? undefined }),
      "terminal.list": ({ projectId }) => ({ terminals: host.requireProject(projectId).terminals.list() }),
      "terminal.input": ({ projectId, terminalId, data }) =>
        host.requireProject(projectId).terminals.input(terminalId, data),
      "terminal.resize": ({ projectId, terminalId, cols, rows }) =>
        host.requireProject(projectId).terminals.resize(terminalId, cols ?? 80, rows ?? 24),
      "terminal.close": ({ projectId, terminalId }) => host.requireProject(projectId).terminals.close(terminalId),
      "terminal.subscribe": ({ projectId, terminalId }, { conn }) => {
        const rt = host.requireProject(projectId);
        // Before the subscription is added: an unknown terminal is refused, and that client could never end it.
        const initial = terminalId ? rt.terminals.getBuffer(terminalId) : { buffer: "", seq: 0 };
        const streamId = randomUUID();
        const fn = (ev: TerminalDataEvent) => {
          if (terminalId && ev.terminalId !== terminalId) return;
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
        return { streamId, ...initial };
      },
      "terminal.unsubscribe": unsubscribe,

      // --- Out-of-Journal StreamHub (T3 CommandOutputHub pattern) ---
      "stream.read": ({ projectId, streamId, maxChars }) =>
        host.requireProject(projectId).streams.readTail(streamId, maxChars ?? undefined),
      "stream.subscribe": ({ projectId, streamId, maxChars }, { conn }) => {
        const rt = host.requireProject(projectId);
        const subscriptionId = randomUUID();
        const unsub = rt.streams.subscribe(streamId, ev => {
          conn.send({
            kind: "evt",
            streamId: subscriptionId,
            topic: "stream.chunk",
            provisional: true,
            payload: ev,
          });
        });
        conn.cleanups.set(subscriptionId, unsub);
        return { subscriptionId, ...rt.streams.readTail(streamId, maxChars ?? undefined) };
      },
      "stream.unsubscribe": unsubscribe,
    } satisfies Partial<RpcHandlers>,
  };
}
