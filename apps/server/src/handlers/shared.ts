/**
 * What the handler modules of the host share (R3, #63). `HostServer` keeps the transport, the clients, the open projects
 * and their lifecycle; a module here has the methods of one command family.
 *
 * A module exports one function. It takes the part of the host that its family uses, as a type that names each part, and
 * returns the handlers by method name: `mapped` for the methods of the RPC method map (R2, #62), `unmapped` for those
 * that still take untyped params. When a method gets its schema, its handler moves from `unmapped` to `mapped`.
 */
import {
  isRpcMethod,
  type EventRecord,
  type NormalizedTurnEvent,
  type RpcFrame,
  type RpcMethod,
  type RpcParamsOf,
  type RpcReqFrame,
  type RpcResultOf,
  type TerminalDataEvent,
} from "../../../../packages/contracts/src/index.ts";
import type { ScriptSupervisor } from "../../../../packages/execution/src/index.ts";
import type { HarnessManager, WireRecord } from "../../../../packages/harness/src/index.ts";
import type { Project } from "../../../../packages/storage/src/index.ts";
import type { LogJobs } from "../../../../src/jobs.ts";
import type { RpcParams } from "../rpc-params.ts";
import type { StreamHub } from "../stream-hub.ts";
import type { TerminalManager } from "../terminal.ts";
import type { ThreadStore } from "../threads.ts";

/** The client of a request, as far as a handler needs it. Authentication and closing stay in `HostServer`. */
export type HandlerClient = {
  clientId: string;
  transport: "ipc" | "ws";
  send: (frame: RpcFrame) => void;
  /** Run when the client disconnects; a subscription puts its end here under its stream ID. */
  cleanups: Map<string, () => void>;
};

export type ProjectRuntime = {
  projectId: string;
  root: string;
  project: Project;
  supervisor: ScriptSupervisor;
  harness: HarnessManager;
  terminals: TerminalManager;
  streams: StreamHub;
  threads: ThreadStore;
  jobs: LogJobs;
  demoBusy: boolean;
  /** Running requests that write to the project after a wait; `WRITES_AFTER_WAIT` in `host.ts` lists them. */
  lateWrites: number;
  unsubCommit: () => void;
  unsubHarnessEvent: () => void;
  unsubHarnessWire: () => void;
  unsubTerminalData: () => void;
  journalSubs: Map<string, (e: EventRecord) => void>;
  harnessEventSubs: Map<string, (ev: NormalizedTurnEvent) => void>;
  harnessWireSubs: Map<string, (rec: WireRecord) => void>;
  terminalSubs: Map<string, (ev: TerminalDataEvent) => void>;
};

/** A host for the families that only need an open project, and only the parts `K` of it. */
export type ProjectHost<K extends keyof ProjectRuntime> = {
  /** Finds an open project by its ID or root; otherwise fails with INVALID_REQUEST or PROJECT_NOT_OPEN. */
  requireProject: (projectIdOrRoot: unknown) => Pick<ProjectRuntime, K>;
};

/** One handler per method of the RPC method map, with checked params and a result of the declared type. */
export type RpcHandlers = {
  [M in RpcMethod]: (params: RpcParamsOf<M>, call: RpcCall) => RpcResultOf<M> | Promise<RpcResultOf<M>>;
};

/** Where the params came from: the request as it was sent, and the client that sent it. */
export type RpcCall = { conn: HandlerClient; req: RpcReqFrame };

/**
 * A request for a method that is not in the map: its params as they were sent, and the project and the request ID from
 * `meta` or from them.
 */
export type UnmappedCall = { conn: HandlerClient; p: RpcParams; projectId: unknown; requestId: RpcParams[string] };

export type UnmappedHandlers = Record<string, (call: UnmappedCall) => unknown>;

/**
 * One table from the `unmapped` handlers of all families. A method in two families would silently lose one of its
 * handlers, and one that is also in the RPC method map would never be called, so the host does not start with either.
 */
export function mergeUnmapped(...families: UnmappedHandlers[]): UnmappedHandlers {
  const all: UnmappedHandlers = {};
  for (const family of families) {
    for (const [method, handler] of Object.entries(family)) {
      if (Object.hasOwn(all, method)) throw new Error(`Two handlers for the method ${method}`);
      if (isRpcMethod(method)) throw new Error(`${method} is in the RPC method map: its handler belongs in \`mapped\``);
      all[method] = handler;
    }
  }
  return all;
}

/** Ends a subscription of this client. */
export function unsubscribe({ conn, p }: UnmappedCall) {
  const streamId = String(p.streamId || p.subscriptionId || "");
  const fn = conn.cleanups.get(streamId);
  if (fn) {
    fn();
    conn.cleanups.delete(streamId);
  }
  return { unsubscribed: Boolean(fn) };
}
