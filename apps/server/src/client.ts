import * as fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import {
  PROTOCOL_VERSION,
  ServiceError,
  type RpcEvtFrame,
  type RpcFrame,
  type RpcMeta,
  type RpcMethod,
  type RpcRequestArgs,
  type RpcResultOf,
  type UnmappedRpcMethod,
} from "../../../packages/contracts/src/index.ts";
import { DAEMON_EXIT } from "./daemon-exit.ts";
import { hostIpcAddress, resolveHostDir } from "./host.ts";
import type { RpcResult } from "./rpc-params.ts";

export type HostTransportMode = "ipc" | "ws";

export type HostConnectionInfo = {
  hostDir: string;
  token: string;
  ipcEndpoint: string;
  wsUrl: string;
  httpUrl: string;
  port: number;
  pid: number;
  hostId: string;
  daemonEntry?: string;
};

export function readHostConnectionInfo(hostDir?: string): HostConnectionInfo {
  const dir = resolveHostDir(hostDir);
  const token = process.env.ADEPT_HOST_TOKEN ?? fs.readFileSync(path.join(dir, "session.key"), "utf8").trim();
  const wsInfo = JSON.parse(fs.readFileSync(path.join(dir, "ws.json"), "utf8"));
  const ipcEndpoint =
    process.env.ADEPT_IPC_ENDPOINT ??
    (fs.existsSync(path.join(dir, "endpoint"))
      ? fs.readFileSync(path.join(dir, "endpoint"), "utf8").trim()
      : hostIpcAddress(dir));
  return {
    hostDir: dir,
    token,
    ipcEndpoint,
    wsUrl: process.env.ADEPT_WS_URL ?? wsInfo.url,
    httpUrl: wsInfo.httpUrl ?? `http://127.0.0.1:${wsInfo.port}`,
    port: Number(wsInfo.port),
    pid: Number(wsInfo.pid),
    hostId: String(wsInfo.hostId || ""),
    ...(typeof wsInfo.daemonEntry === "string" ? { daemonEntry: wsInfo.daemonEntry } : {}),
  };
}

export class HostClient {
  private nextId = 0;
  // The result of a method that is not in the RPC method map (R2, #62) is untyped: see rpc-params.ts.
  private pending = new Map<string, { ok: (v: RpcResult) => void; fail: (e: Error) => void }>();
  private eventHandlers = new Map<string, (ev: RpcEvtFrame) => void>();
  private anyEventHandlers = new Set<(ev: RpcEvtFrame) => void>();
  private sendRaw!: (text: string) => void;
  private closeRaw!: () => void;
  private closed = false;

  static async connect(
    opts: {
      hostDir?: string;
      transport?: HostTransportMode;
      clientKind?: string;
      tokenOverride?: string;
      wsUrlOverride?: string;
      ipcEndpointOverride?: string;
    } = {},
  ): Promise<{ client: HostClient; hello: RpcResult }> {
    const dir = resolveHostDir(opts.hostDir);
    const token =
      opts.tokenOverride ??
      process.env.ADEPT_HOST_TOKEN ??
      fs.readFileSync(path.join(dir, "session.key"), "utf8").trim();
    const client = new HostClient();

    if (opts.transport === "ws") {
      const url =
        opts.wsUrlOverride ??
        process.env.ADEPT_WS_URL ??
        JSON.parse(fs.readFileSync(path.join(dir, "ws.json"), "utf8")).url;
      await client.openWs(url);
    } else {
      const endpoint =
        opts.ipcEndpointOverride ??
        process.env.ADEPT_IPC_ENDPOINT ??
        (fs.existsSync(path.join(dir, "endpoint"))
          ? fs.readFileSync(path.join(dir, "endpoint"), "utf8").trim()
          : hostIpcAddress(dir));
      await client.openIpc(endpoint);
    }

    const hello = await client.request("host.hello", {
      protocolVersion: PROTOCOL_VERSION,
      token,
      clientKind: opts.clientKind ?? "cli",
      clientVersion: "0.0.1",
    });
    return { client, hello };
  }

  private openIpc(endpoint: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(endpoint);
      sock.setEncoding("utf8");
      let settled = false;
      let buf = "";
      sock.once("connect", () => {
        settled = true;
        this.sendRaw = text => sock.write(text + "\n");
        this.closeRaw = () => sock.destroy();
        resolve();
      });
      sock.on("data", (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) this.onFrame(line);
        }
      });
      sock.on("error", err => {
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this.failAll(err);
        }
      });
      sock.on("close", () => this.failAll(new ServiceError("TRANSPORT_ERROR", "Host IPC connection closed")));
    });
  }

  private openWs(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new globalThis.WebSocket(url);
      let settled = false;
      ws.addEventListener("open", () => {
        settled = true;
        this.sendRaw = text => ws.send(text);
        this.closeRaw = () => ws.close();
        resolve();
      });
      ws.addEventListener("message", ev => {
        if (typeof ev.data === "string") this.onFrame(ev.data);
      });
      ws.addEventListener("error", () => {
        const err = new ServiceError("TRANSPORT_ERROR", "Host WebSocket error");
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this.failAll(err);
        }
      });
      ws.addEventListener("close", () => {
        this.failAll(new ServiceError("TRANSPORT_ERROR", "Host WebSocket closed"));
      });
    });
  }

  private failAll(err: Error) {
    this.closed = true;
    for (const p of this.pending.values()) p.fail(err);
    this.pending.clear();
  }

  private onFrame(raw: string) {
    let frame: RpcFrame;
    try {
      frame = JSON.parse(raw) as RpcFrame;
    } catch {
      return;
    }
    if (frame.kind === "res") {
      const p = this.pending.get(frame.id);
      if (!p) return;
      this.pending.delete(frame.id);
      if (frame.ok === true) p.ok(frame.result);
      else p.fail(new ServiceError(frame.failure.code, frame.failure.message, frame.failure.details));
    } else if (frame.kind === "evt") {
      const specific = this.eventHandlers.get(frame.streamId);
      specific?.(frame);
      for (const fn of this.anyEventHandlers) fn(frame);
    }
  }

  onStream(streamId: string, fn: (ev: RpcEvtFrame) => void): () => void {
    this.eventHandlers.set(streamId, fn);
    return () => this.eventHandlers.delete(streamId);
  }

  onAnyEvent(fn: (ev: RpcEvtFrame) => void): () => void {
    this.anyEventHandlers.add(fn);
    return () => this.anyEventHandlers.delete(fn);
  }

  /** A method of the RPC method map, with typed params and result. */
  request<M extends RpcMethod>(method: M, ...args: RpcRequestArgs<M>): Promise<RpcResultOf<M>>;
  /** Any other method, untyped until it moves to the map. */
  request<T = RpcResult, M extends string = string>(
    method: UnmappedRpcMethod<M>,
    params?: Record<string, unknown>,
    meta?: RpcMeta,
  ): Promise<T>;
  request(method: string, params: Record<string, unknown> = {}, meta?: RpcMeta): Promise<RpcResult> {
    if (this.closed) {
      return Promise.reject(new ServiceError("TRANSPORT_ERROR", "Host client is closed"));
    }
    const id = String(++this.nextId);
    return new Promise((ok, fail) => {
      this.pending.set(id, { ok, fail });
      this.sendRaw(JSON.stringify({ kind: "req", id, method, params, ...(meta ? { meta } : {}) }));
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.closeRaw();
  }
}

function daemonEntryPath(): string {
  const here = fileURLToPath(import.meta.url);
  if (here.endsWith(".mjs")) {
    return fileURLToPath(new URL("./host-daemon.mjs", import.meta.url));
  }
  return fileURLToPath(new URL("./daemon.ts", import.meta.url));
}

function normalizeEntry(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** The pause before another start when the lock of the folder is held. */
const LOCK_RETRY_MS = 500;
/** How long to wait after the daemon ended: its error message can still be on the way, or another host may answer. */
const EXIT_GRACE_MS = 1000;

export async function ensureHost(hostDir?: string): Promise<string> {
  const dir = resolveHostDir(hostDir);
  fs.mkdirSync(dir, { recursive: true });
  const expectedEntry = daemonEntryPath();
  try {
    const { client } = await HostClient.connect({ hostDir: dir, transport: "ipc" });
    try {
      const info = await client.request("host.info");
      const runningEntry = typeof info?.daemonEntry === "string" ? info.daemonEntry : "";
      const bothBundled = runningEntry.endsWith(".mjs") && expectedEntry.endsWith(".mjs");
      const stale =
        !runningEntry ||
        !fs.existsSync(runningEntry) ||
        (bothBundled && normalizeEntry(runningEntry) !== normalizeEntry(expectedEntry));
      if (!stale) {
        return dir;
      }
      // Existing daemon belongs to an older/moved installation: restart gracefully if idle.
      try {
        await client.request("host.shutdown");
      } catch {
        // Active work is in flight; keep using the running daemon without interrupting it.
        return dir;
      }
    } finally {
      client.close();
    }
    for (let i = 0; i < 60; i++) {
      try {
        const { client: probe } = await HostClient.connect({ hostDir: dir, transport: "ipc" });
        probe.close();
        await wait(40);
      } catch {
        break;
      }
    }
  } catch {
    // No daemon answers in this folder, or the stale one has shut down: start a new one below.
  }

  let startupError = "";
  let retryAt = Infinity;
  /** Set when the daemon ended before it answered. Nobody else starts one for this client, so it stops waiting then. */
  let ended: { at: number; how: string } | undefined;
  const startDaemon = () => {
    retryAt = Infinity;
    const child = spawn(process.execPath, [expectedEntry, dir], {
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    child.on("error", e => {
      startupError = e.message;
    });
    child.on("message", m => {
      if (typeof m === "string") startupError = m;
    });
    // The holder of the lock is either about to answer below, or it is stopping and the next daemon can take over.
    child.on("exit", (code, signal) => {
      if (code === DAEMON_EXIT.locked) retryAt = performance.now() + LOCK_RETRY_MS;
      else ended = { at: performance.now(), how: signal ?? `exit code ${code}` };
    });
    child.unref();
    child.channel?.unref();
  };
  startDaemon();

  // Startup includes loading the scientific adapters on cold machines. Allow
  // contention with concurrent launchers, but return as soon as IPC is ready.
  const startupDeadline = performance.now() + 30000;
  while (performance.now() < startupDeadline) {
    if (startupError) throw Error(startupError);
    try {
      const { client } = await HostClient.connect({ hostDir: dir, transport: "ipc" });
      client.close();
      return dir;
    } catch {
      await wait(50);
    }
    if (ended && performance.now() >= ended.at + EXIT_GRACE_MS) {
      throw Error(`The ADEPT host in ${dir} ended during its start (${ended.how})`);
    }
    if (performance.now() >= retryAt) startDaemon();
  }
  throw Error("Could not start ADEPT host server in " + dir);
}
