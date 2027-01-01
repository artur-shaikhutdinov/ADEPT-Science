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

/**
 * How long a client waits for the answer to its hello. One step of a busy host can take long: up to 29 s were measured for
 * the first grant of a Python folder, and 9 s for the replay of a large journal.
 */
const ANSWER_LIMIT_MS = 60_000;
/** How long a client that was refused reads the files of the host again: a new host writes them after it listens. */
const REREAD_MS = 1000;

type ConnectOptions = {
  hostDir?: string;
  transport?: HostTransportMode;
  clientKind?: string;
  tokenOverride?: string;
  wsUrlOverride?: string;
  ipcEndpointOverride?: string;
  answerLimitMs?: number;
};

/** The ID that the running host left in its folder, or undefined. Other users cannot read it there. */
function hostIdIn(dir: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "ws.json"), "utf8")).hostId;
  } catch {
    return undefined;
  }
}

/**
 * The temporary folder is open to all users, so another one can have a socket at the address of a host that has ended. It
 * would get the key. Windows does not tell Node whose a pipe is; there only the ID of the host shows that it is the right one.
 */
function refuseForeignSocket(endpoint: string, hostDir: string) {
  if (process.platform === "win32") return;
  const { uid } = fs.lstatSync(endpoint);
  if (uid === process.getuid!() || uid === fs.statSync(hostDir).uid) return;
  throw new ServiceError("UNAUTHORIZED", `The socket ${endpoint} belongs to another user`);
}

export class HostClient {
  private nextId = 0;
  private pending = new Map<string, { ok: (v: RpcResult) => void; fail: (e: Error) => void }>();
  private eventHandlers = new Map<string, (ev: RpcEvtFrame) => void>();
  private anyEventHandlers = new Set<(ev: RpcEvtFrame) => void>();
  private sendRaw!: (text: string) => void;
  private closeRaw = () => {};
  private closed = false;

  static async connect(opts: ConnectOptions = {}): Promise<{ client: HostClient; hello: RpcResult }> {
    const rereadUntil = performance.now() + REREAD_MS;
    for (;;) {
      try {
        return await HostClient.connectOnce(opts);
      } catch (error) {
        const keyFromFile = (opts.tokenOverride ?? process.env.ADEPT_HOST_TOKEN) === undefined;
        const refused = error instanceof ServiceError && error.failure.code === "UNAUTHORIZED";
        if (!keyFromFile || !refused || performance.now() >= rereadUntil) throw error;
        await wait(50);
      }
    }
  }

  private static async connectOnce(opts: ConnectOptions): Promise<{ client: HostClient; hello: RpcResult }> {
    const dir = resolveHostDir(opts.hostDir);
    const givenToken = opts.tokenOverride ?? process.env.ADEPT_HOST_TOKEN;
    const token = givenToken ?? fs.readFileSync(path.join(dir, "session.key"), "utf8").trim();
    const client = new HostClient();

    const greet = async (): Promise<RpcResult> => {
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
        refuseForeignSocket(endpoint, dir);
        await client.openIpc(endpoint);
      }
      const hello = await client.requestByName("host.hello", {
        protocolVersion: PROTOCOL_VERSION,
        token,
        clientKind: opts.clientKind ?? "cli",
        clientVersion: "0.0.1",
      });
      // Any program can say yes. Only the host knows its ID, and it gives it to nobody without the key.
      if (givenToken === undefined && hello?.hostId !== hostIdIn(dir)) {
        throw new ServiceError("UNAUTHORIZED", "Another program answers at the address of the ADEPT host");
      }
      return hello;
    };

    const limit = opts.answerLimitMs ?? ANSWER_LIMIT_MS;
    let timer: NodeJS.Timeout | undefined;
    const silence = new Promise<never>((_, reject) => {
      const error = new ServiceError("TRANSPORT_ERROR", `The ADEPT host did not answer within ${limit / 1000} s`);
      timer = setTimeout(() => reject(error), limit);
    });
    try {
      return { client, hello: await Promise.race([greet(), silence]) };
    } catch (error) {
      // An open connection would keep the process alive.
      client.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private openIpc(endpoint: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(endpoint);
      this.closeRaw = () => sock.destroy();
      sock.setEncoding("utf8");
      let settled = false;
      let buf = "";
      sock.once("connect", () => {
        settled = true;
        this.sendRaw = text => sock.write(text + "\n");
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
      this.closeRaw = () => ws.close();
      let settled = false;
      ws.addEventListener("open", () => {
        settled = true;
        this.sendRaw = text => ws.send(text);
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

  /** A method of the RPC method map (R2, #62), with typed params and result. */
  request<M extends RpcMethod>(method: M, ...[params, meta]: RpcRequestArgs<M>): Promise<RpcResultOf<M>> {
    return this.requestByName(method, params, meta);
  }

  /**
   * A method whose name is only known at runtime: the CLI makes some names from its arguments. Nothing about the params
   * and the result is checked here; the host refuses wrong params and names that it does not know.
   */
  requestByName<T = RpcResult>(method: string, params: Record<string, unknown> = {}, meta?: RpcMeta): Promise<T> {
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
/** For the first question, when a host may be busy. If it does not answer, another start does it no harm: it has the lock. */
const FIRST_ANSWER_MS = 30_000;
/** For each later one. It is short, because the daemon can report an error meanwhile. */
const NEXT_ANSWER_MS = 5000;
/** Startup includes loading the scientific adapters on cold machines. */
const STARTUP_LIMIT_MS = 30_000;

/** Above this size the log of the host goes on in a new file. The one before it stays as `host.log.old`. */
const LOG_LIMIT = 1024 * 1024;

/** What the host writes to stderr goes to `host.log` in its folder: it runs without a window or a terminal. */
function openHostLog(dir: string): number | "ignore" {
  const file = path.join(dir, "host.log");
  try {
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > LOG_LIMIT) fs.renameSync(file, file + ".old");
    const log = fs.openSync(file, "a", 0o600);
    fs.writeSync(log, `${new Date().toISOString()} HOST_START\n`);
    return log;
  } catch {
    // The host is needed more than its log.
    return "ignore";
  }
}

/**
 * Returns the folder of a host that answers, and starts one if none does. The limits are for tests. A host that is started
 * takes `wsPort` if it is free: a window can connect only to the port that its page was loaded for.
 */
export async function ensureHost(
  hostDir?: string,
  firstAnswerMs = FIRST_ANSWER_MS,
  startupLimitMs = STARTUP_LIMIT_MS,
  wsPort?: number,
): Promise<string> {
  const dir = resolveHostDir(hostDir);
  fs.mkdirSync(dir, { recursive: true });
  const expectedEntry = daemonEntryPath();
  try {
    const { client } = await HostClient.connect({ hostDir: dir, transport: "ipc", answerLimitMs: firstAnswerMs });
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
        const { client: probe } = await HostClient.connect({
          hostDir: dir,
          transport: "ipc",
          answerLimitMs: NEXT_ANSWER_MS,
        });
        probe.close();
        await wait(40);
      } catch {
        break;
      }
    }
  } catch {
    // No daemon of this folder answers, or the stale one has shut down: start a new one below.
  }

  let startupError = "";
  let retryAt = Infinity;
  /** Another host has the lock of the folder. */
  let locked = false;
  /** Set when the daemon ended before it answered. Nobody else starts one for this client, so it stops waiting then. */
  let ended: { at: number; how: string } | undefined;
  const startDaemon = () => {
    retryAt = Infinity;
    const log = openHostLog(dir);
    const child = spawn(process.execPath, [expectedEntry, dir, ...(wsPort ? [String(wsPort)] : [])], {
      detached: true,
      stdio: ["ignore", "ignore", log, "ipc"],
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    // The host has its own handle now.
    if (log !== "ignore") fs.closeSync(log);
    child.on("error", e => {
      startupError = e.message;
    });
    child.on("message", m => {
      if (typeof m !== "string") return;
      startupError = m;
      // Acknowledge delivery before the failing daemon exits and closes its Windows pipe.
      if (child.connected) child.disconnect();
    });
    // The holder of the lock is either about to answer below, or it is stopping and the next daemon can take over.
    child.on("exit", (code, signal) => {
      locked = code === DAEMON_EXIT.locked;
      if (locked) retryAt = performance.now() + LOCK_RETRY_MS;
      else ended = { at: performance.now(), how: signal ?? `exit code ${code}` };
    });
    child.unref();
    child.channel?.unref();
  };
  startDaemon();

  // Allow contention with concurrent launchers, but return as soon as IPC is ready.
  const startupDeadline = performance.now() + startupLimitMs;
  while (performance.now() < startupDeadline) {
    try {
      const { client } = await HostClient.connect({ hostDir: dir, transport: "ipc", answerLimitMs: NEXT_ANSWER_MS });
      client.close();
      return dir;
    } catch {
      await wait(50);
    }
    if (startupError) throw Error(startupError);
    if (ended && performance.now() >= ended.at + EXIT_GRACE_MS) {
      throw Error(`The ADEPT host in ${dir} ended during its start (${ended.how})`);
    }
    if (performance.now() >= retryAt) startDaemon();
  }
  if (locked) throw Error(`Another ADEPT host holds ${dir} but does not answer`);
  throw Error("Could not start ADEPT host server in " + dir);
}
