import { WS_HOST_FAILED } from "../../../../packages/contracts/src/browser.ts";
import type {
  Failure,
  HostInfo,
  RpcEvtFrame,
  RpcFrame,
  RpcMeta,
  RpcMethod,
  RpcRequestArgs,
  RpcResultOf,
} from "../../../../packages/contracts/src/index.ts";

/**
 * `foreignHost`: another program answers at the address of the host. The client has stopped and does not try again.
 * `hostStarting`: the host has ended after an error, and the desktop app starts the next one. `hostFailed`: that did not
 * help, and the client waits for `startHost()`.
 */
export type ConnectionState =
  "connecting" | "connected" | "reconnecting" | "disconnected" | "foreignHost" | "hostStarting" | "hostFailed";

type HostAddress = { wsUrl: string; token: string; hostId?: string };
type ClientOptions = HostAddress & {
  clientKind: "desktop" | "web";
  locale?: string;
  /** Starts the next host after one that has failed. Without it the client connects to the same address again. */
  nextHost?: (failedHostId: string, byUser: boolean) => Promise<HostAddress>;
};

export class ClientRpcError extends Error {
  readonly failure: Failure;
  constructor(failure: Failure) {
    super(failure.message);
    this.name = "ClientRpcError";
    this.failure = failure;
  }
}

export class WsTransportClient {
  private ws: WebSocket | null = null;
  private nextId = 0;
  private pending = new Map<string, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  private eventListeners = new Set<(ev: RpcEvtFrame) => void>();
  private statusListeners = new Set<(state: ConnectionState, reason?: string) => void>();
  private reconnectListeners = new Set<() => void>();
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private stopped = false;
  /**
   * True only between a successful `host.hello` and the socket's close. The host closes a WebSocket that sends anything
   * but `host.hello` before authenticating (#49), so `request()` refuses other calls until then: an outbox flush or a
   * refresh racing a reconnect gets a TRANSPORT_ERROR instead of turning the reconnect into a close loop.
   */
  private authenticated = false;
  private state: ConnectionState = "connecting";
  private address: HostAddress;
  private readonly nextHost?: ClientOptions["nextHost"];
  /** The host was started for this client and has not answered it yet. If it is gone by then, it has failed again. */
  private untried = false;
  private readonly clientKind: "desktop" | "web";
  private locale: string;
  private connectAttempt = 0;

  /** Without `hostId` the client believes each program that takes the token. */
  constructor(opts: ClientOptions) {
    this.address = opts;
    this.nextHost = opts.nextHost;
    this.clientKind = opts.clientKind;
    this.locale = opts.locale ?? "en";
  }

  setLocale(locale: string) {
    this.locale = locale;
  }

  getState(): ConnectionState {
    return this.state;
  }

  onStatus(fn: (state: ConnectionState, reason?: string) => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  onEvent(fn: (ev: RpcEvtFrame) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  onReconnect(fn: () => void): () => void {
    this.reconnectListeners.add(fn);
    return () => this.reconnectListeners.delete(fn);
  }

  private setStatus(next: ConnectionState, reason?: string) {
    this.state = next;
    for (const fn of this.statusListeners) {
      try {
        fn(next, reason);
      } catch (err) {
        console.error("A listener for the connection failed:", err);
      }
    }
  }

  async connect(): Promise<HostInfo> {
    if (this.stopped) throw new Error("Transport client stopped");
    this.clearTimers();
    this.setStatus(this.connectAttempt === 0 ? "connecting" : "reconnecting");
    this.connectAttempt++;

    return await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.address.wsUrl);
      this.ws = ws;
      this.authenticated = false;
      let settled = false;

      ws.addEventListener("open", async () => {
        try {
          const hello = (await this.send("host.hello", {
            protocolVersion: 1,
            token: this.address.token,
            clientKind: this.clientKind,
            clientVersion: "0.0.1",
            locale: this.locale,
          })) as HostInfo;
          // Any program can say yes, also without an answer like that. A host has a new port, token and ID after each start, so the one of this window has
          // ended, and connecting again would only give its token away again.
          if (this.address.hostId && hello?.hostId !== this.address.hostId) {
            this.stopped = true;
            this.setStatus("foreignHost");
            throw new ClientRpcError({
              version: 1,
              code: "UNAUTHORIZED",
              message: "Another program answers at the address of the ADEPT host",
            });
          }
          settled = true;
          this.untried = false;
          if (this.ws === ws) this.authenticated = true;
          this.setStatus("connected");
          this.startPing();
          resolve(hello);
          if (this.connectAttempt > 1) {
            for (const fn of this.reconnectListeners) {
              try {
                fn();
              } catch (err) {
                console.error("A listener for the new connection failed:", err);
              }
            }
          }
        } catch (err) {
          settled = true;
          ws.close();
          reject(err);
        }
      });

      ws.addEventListener("message", ev => {
        if (typeof ev.data === "string") this.handleFrame(ev.data);
      });

      ws.addEventListener("error", () => {
        const err = new ClientRpcError({
          version: 1,
          code: "TRANSPORT_ERROR",
          message: "Host WebSocket connection error",
        });
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      ws.addEventListener("close", ({ code }) => {
        if (this.ws === ws) this.authenticated = false;
        this.clearPing();
        this.failPending(
          new ClientRpcError({
            version: 1,
            code: "TRANSPORT_ERROR",
            message: "Host WebSocket closed",
          }),
        );
        if (!this.stopped && (code === WS_HOST_FAILED || this.untried) && this.nextHost && this.address.hostId) {
          void this.startHost(false);
        } else if (!this.stopped) {
          this.setStatus("reconnecting", "Connection closed");
          this.scheduleReconnect();
        } else if (this.state !== "foreignHost") {
          this.setStatus("disconnected");
        }
      });
    });
  }

  /** The host has ended after an error: asks for the next one and connects to it. A click may try again in `hostFailed`. */
  async startHost(byUser = true): Promise<void> {
    const { hostId } = this.address;
    if (this.stopped || !this.nextHost || !hostId || (byUser && this.state !== "hostFailed")) return;
    this.setStatus("hostStarting");
    this.untried = false;
    try {
      this.address = await this.nextHost(hostId, byUser);
      this.untried = true;
    } catch (err) {
      if (!this.stopped) this.setStatus("hostFailed", err instanceof Error ? err.message : String(err));
      return;
    }
    // If this fails, the close of the socket says what comes next.
    if (!this.stopped) await this.connect().catch(() => {});
  }

  private startPing() {
    this.clearPing();
    this.pingTimer = window.setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ kind: "ping", ts: Date.now() }));
        } catch {
          // The socket is closing, and its close event does the rest.
        }
      }
    }, 15000);
  }

  private clearPing() {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearTimers() {
    this.clearPing();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect() {
    if (this.stopped || this.reconnectTimer !== null) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      this.connect().catch(() => {
        if (!this.stopped) this.scheduleReconnect();
      });
    }, 250);
  }

  private failPending(err: Error) {
    for (const p of this.pending.values()) p.fail(err);
    this.pending.clear();
  }

  private handleFrame(raw: string) {
    let frame: RpcFrame;
    try {
      frame = JSON.parse(raw) as RpcFrame;
    } catch {
      console.error("A message of the host is not JSON");
      return;
    }
    if (frame.kind === "res") {
      const p = this.pending.get(frame.id);
      if (!p) return;
      this.pending.delete(frame.id);
      if (frame.ok === true) p.ok(frame.result);
      else {
        const failFrame = frame as { failure: Failure };
        p.fail(new ClientRpcError(failFrame.failure));
      }
    } else if (frame.kind === "evt" && this.authenticated) {
      for (const fn of this.eventListeners) {
        try {
          fn(frame);
        } catch (err) {
          console.error(`A listener for ${frame.topic} failed:`, err);
        }
      }
    }
  }

  /** Whether `host.hello` has succeeded on the current socket; only then does `request()` send. */
  isAuthenticated(): boolean {
    return this.authenticated && this.ws?.readyState === WebSocket.OPEN;
  }

  /** A method of the RPC method map (R2, #62), with typed params and result. */
  request<M extends RpcMethod>(method: M, ...[params, meta]: RpcRequestArgs<M>): Promise<RpcResultOf<M>> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && !this.authenticated) {
      return Promise.reject(
        new ClientRpcError({
          version: 1,
          code: "TRANSPORT_ERROR",
          message: "Host WebSocket is not authenticated yet",
        }),
      );
    }
    return this.send(method, params, meta) as Promise<RpcResultOf<M>>;
  }

  private send(method: string, params: Record<string, unknown> = {}, meta?: RpcMeta): Promise<unknown> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new ClientRpcError({
          version: 1,
          code: "TRANSPORT_ERROR",
          message: "Host WebSocket is not connected",
        }),
      );
    }
    const id = String(++this.nextId);
    return new Promise((ok, fail) => {
      this.pending.set(id, { ok, fail });
      try {
        this.ws!.send(JSON.stringify({ kind: "req", id, method, params, ...(meta ? { meta } : {}) }));
      } catch (err) {
        this.pending.delete(id);
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close() {
    this.stopped = true;
    this.clearTimers();
    try {
      this.ws?.close();
    } catch {
      // It was not open yet. Nothing is sent over it any more.
    }
    this.ws = null;
    this.authenticated = false;
    this.setStatus("disconnected");
  }
}
