import type { Failure } from "./failures.ts";

// --- V-03 host protocol v1 and multi-harness contracts ---

export const PROTOCOL_VERSION = 1 as const;

export type RpcReqFrame = {
  kind: "req";
  id: string;
  method: string;
  params?: Record<string, unknown>;
  meta?: { projectId?: string; requestId?: string };
};

export type RpcResFrame =
  { kind: "res"; id: string; ok: true; result: unknown } | { kind: "res"; id: string; ok: false; failure: Failure };

export type RpcEvtFrame = {
  kind: "evt";
  streamId: string;
  topic: string;
  seq?: number;
  provisional?: boolean;
  payload: unknown;
};

export type RpcPingFrame = { kind: "ping"; ts: number };
export type RpcPongFrame = { kind: "pong"; ts: number };
export type RpcFrame = RpcReqFrame | RpcResFrame | RpcEvtFrame | RpcPingFrame | RpcPongFrame;
