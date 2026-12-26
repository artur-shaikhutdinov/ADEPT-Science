/**
 * What the handler modules of the host share (R3, #63). `HostServer` keeps the transport, the clients, the open projects
 * and their lifecycle; a module here has the methods of one command family.
 *
 * A module exports one function. It takes the part of the host that its family uses, as a type that names each part, and
 * returns the handlers by method name: `mapped` for the methods of the RPC method map (R2, #62), `unmapped` for those
 * that still take untyped params. When a method gets its schema, its handler moves from `unmapped` to `mapped`. A family
 * whose methods are told apart behind their prefix also returns `rules`.
 */
import { randomUUID } from "node:crypto";
import {
  isRpcMethod,
  type EventRecord,
  type NormalizedTurnEvent,
  type RpcEvtFrame,
  type RpcFrame,
  type RpcMethod,
  type RpcParamsOf,
  type RpcReqFrame,
  type RpcResultOf,
  type TerminalDataEvent,
  type WireRecord,
} from "../../../../packages/contracts/src/index.ts";
import type { ScriptSupervisor } from "../../../../packages/execution/src/index.ts";
import type { HarnessManager } from "../../../../packages/harness/src/index.ts";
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
  /** The TeX run of the project, until its result is answered or published. A project has one at a time. */
  texRun: { operation: AbortController; ended: Promise<void> } | null;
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
 * The checked params of a command that the journal keeps by a digest of its params, as the client sent them: with the
 * two IDs if they were among them. A repeated request, also one that an older version recorded, is compared with that
 * digest, so the schema of such a command must neither change a value nor add one.
 */
export const asRecorded = (params: object, { req }: Pick<RpcCall, "req">): RpcParams => ({
  ...params,
  projectId: req.params?.projectId,
  requestId: req.params?.requestId,
});

/**
 * A request for a method that is not in the map: the method and its params as they were sent, and the project and the
 * request ID from `meta` or from them.
 */
export type UnmappedCall = {
  conn: HandlerClient;
  method: string;
  p: RpcParams;
  projectId: unknown;
  requestId: RpcParams[string];
};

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

/**
 * Takes every method for which `matches` is true, also one that does not exist: the code behind a prefix has its own error
 * for an unknown name. Rules may overlap, and the params may decide between them, so their order counts.
 */
export type UnmappedRule = {
  matches: (method: string, p: RpcParams) => boolean;
  handler: (call: UnmappedCall) => unknown;
};

/** The handler of a method that is not in the map: the one with exactly this name, or that of the first rule that matches. */
export function findUnmapped(
  handlers: UnmappedHandlers,
  rules: readonly UnmappedRule[],
  method: string,
  p: RpcParams,
): UnmappedHandlers[string] | undefined {
  if (Object.hasOwn(handlers, method)) return handlers[method];
  return rules.find(rule => rule.matches(method, p))?.handler;
}

/**
 * Adds a subscription of this client to `subs` and returns its stream ID. Its events are kept until the answer has been
 * sent: only the answer tells the client which stream is its own, and a state in it is older than the events. So the
 * handler must answer without a wait. It reads that state in the same step, and before it calls this if the read can
 * fail: a refused client gets no stream ID and could never end the subscription. Events without a frame are left out.
 */
export function subscribeAfterAnswer<E>(
  conn: HandlerClient,
  subs: Pick<Map<string, (event: E) => void>, "set" | "has" | "delete">,
  toFrame: (event: E) => Omit<RpcEvtFrame, "kind" | "streamId"> | null,
): string {
  const streamId = randomUUID();
  const send = (event: E) => {
    const frame = toFrame(event);
    if (frame) conn.send({ kind: "evt", streamId, ...frame });
  };
  const early: E[] = [];
  let answered = false;
  subs.set(streamId, event => {
    if (answered) send(event);
    else early.push(event);
  });
  conn.cleanups.set(streamId, () => subs.delete(streamId));
  // The host sends the answer in a microtask after the handler, so before this.
  setImmediate(() => {
    // Also takes the events that come while it sends. An unsubscribe, a disconnect and a closed project end it.
    for (const event of early) if (subs.has(streamId)) send(event);
    answered = true;
  });
  return streamId;
}

/** Ends a subscription of this client, whatever method has started it. */
export function unsubscribe(
  { streamId, subscriptionId }: RpcParamsOf<"journal.unsubscribe">,
  { conn }: Pick<RpcCall, "conn">,
) {
  const id = streamId || subscriptionId || "";
  const end = conn.cleanups.get(id);
  end?.();
  conn.cleanups.delete(id);
  return { unsubscribed: Boolean(end) };
}
