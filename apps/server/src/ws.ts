import * as fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";
import { isInside } from "../../../packages/execution/src/inside.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** Largest WebSocket message accepted from an authenticated client. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
/** Largest WebSocket message accepted before `host.hello` succeeds. */
export const PRE_AUTH_MAX_FRAME_BYTES = 64 * 1024;
/** Origin of the desktop renderer, served from the privileged `adept://` scheme (apps/desktop/src/app-protocol.ts). */
export const DESKTOP_ORIGIN = "adept://app";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

/** Outcome of {@link resolveStaticFile}: a file to serve, or the status to answer with. */
export type StaticFileLookup = { status: 200; file: string; contentType: string } | { status: 400 | 404 };

/**
 * Maps a request path to a file under `webRoot`, shared by the host's static HTTP and the desktop's `adept://app`
 * handler (#49). `/` means `index.html`. A malformed %-sequence is 400 (decodeURIComponent throws URIError, and an
 * unauthenticated request must never be able to terminate the process); a path that leaves `webRoot` after decoding
 * (`..`, `%2e%2e`, `%2f`, `%5c`, an absolute or drive path), a directory or a missing file is 404.
 */
export function resolveStaticFile(webRoot: string, rawPath: string): StaticFileLookup {
  let rel: string;
  try {
    rel = decodeURIComponent(rawPath === "/" ? "/index.html" : rawPath).replace(/^\/+/, "");
  } catch {
    return { status: 400 };
  }
  if (!rel) rel = "index.html";
  if (rel.includes("\0")) return { status: 404 };
  const root = path.resolve(webRoot);
  const full = path.resolve(root, rel);
  if (!isInside(root, full)) return { status: 404 };
  try {
    if (!fs.statSync(full).isFile()) return { status: 404 };
  } catch {
    return { status: 404 };
  }
  return {
    status: 200,
    file: full,
    contentType: MIME_TYPES[path.extname(full).toLowerCase()] ?? "application/octet-stream",
  };
}

/**
 * Origin allow-list for the WebSocket `/rpc` upgrade (exact match, see #49 and protocol doc §5.1).
 *
 * - The UI served by this host on its own port: `http://127.0.0.1:<port>`, `http://localhost:<port>`.
 * - The desktop renderer: `adept://app`.
 * - No Origin header at all: browsers always send Origin on a WebSocket handshake, so this is a local
 *   non-browser process (HostClient, scripts); it still has to present the token in `host.hello`.
 *
 * Everything else is rejected: `file://`, `"null"`, other `adept://` hosts, other loopback ports, any other origin.
 */
export function isAllowedOrigin(origin: string | undefined, port: number): boolean {
  if (origin === undefined) return true;
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}` || origin === DESKTOP_ORIGIN;
}

/**
 * Host header allow-list for the WebSocket upgrade and for static HTTP (DNS-rebinding defence).
 * The host binds 127.0.0.1 only, so `[::1]` is not needed.
 */
export function isAllowedHost(host: string | undefined, port: number): boolean {
  if (typeof host !== "string") return false;
  const h = host.toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
}

/**
 * Content-Security-Policy sent as a header with every static response: the policy of the `<meta>` in
 * `apps/web/index.html`, with `connect-src` narrowed to this host's own port and `frame-ancestors 'none'`
 * (which a `<meta>` CSP cannot express). Browsers enforce both policies, so the stricter one wins.
 */
export function contentSecurityPolicy(port: number): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    `connect-src ws://127.0.0.1:${port} ws://localhost:${port} http://127.0.0.1:${port} http://localhost:${port}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Security headers for static HTTP responses. */
export function staticSecurityHeaders(port: number): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": contentSecurityPolicy(port),
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export class WsPeer {
  private readonly socket: Duplex;
  private buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentBytes = 0;
  private maxMessageBytes = MAX_FRAME_BYTES;
  private closed = false;
  private onMessageCb: ((text: string) => void) | null = null;
  private onCloseCb: (() => void) | null = null;

  constructor(socket: Duplex, initialHead: Buffer) {
    this.socket = socket;
    if (initialHead.length > 0) this.onData(initialHead);
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("close", () => this.handleClose());
    socket.on("error", () => this.handleClose());
  }

  onMessage(cb: (text: string) => void) {
    this.onMessageCb = cb;
  }

  onClose(cb: () => void) {
    this.onCloseCb = cb;
  }

  /**
   * Limit for a single frame and for a whole (fragmented) message; larger input closes the socket with 1009.
   * The host keeps it at {@link PRE_AUTH_MAX_FRAME_BYTES} until `host.hello` succeeds.
   */
  setMaxMessageBytes(bytes: number) {
    this.maxMessageBytes = Math.min(bytes, MAX_FRAME_BYTES);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  sendText(text: string) {
    if (this.closed) return;
    try {
      this.socket.write(encodeWsFrame(0x1, Buffer.from(text, "utf8")));
    } catch {
      this.handleClose();
    }
  }

  close(code = 1000) {
    if (this.closed) return;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(code, 0);
    try {
      this.socket.write(encodeWsFrame(0x8, body));
      this.socket.end();
    } catch {
      // The socket is already gone; handleClose() below still runs the cleanup.
    }
    this.handleClose();
  }

  private handleClose() {
    if (this.closed) return;
    this.closed = true;
    this.onCloseCb?.();
  }

  private onData(chunk: Buffer) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : (chunk as Buffer<ArrayBuffer>);
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(this.maxMessageBytes)) {
          this.close(1009);
          return;
        }
        payloadLen = Number(big);
        offset = 10;
      }

      if (payloadLen > this.maxMessageBytes) {
        this.close(1009);
        return;
      }
      const isData = opcode === 0x1 || opcode === 0x0;
      if (isData && this.fragmentBytes + payloadLen > this.maxMessageBytes) {
        // Fragmented messages must respect the same limit as a single frame.
        this.close(1009);
        return;
      }

      const maskBytes = masked ? 4 : 0;
      const frameEnd = offset + maskBytes + payloadLen;
      if (this.buffer.length < frameEnd) return;

      const payload = Buffer.allocUnsafe(payloadLen);
      if (masked) {
        const m0 = this.buffer[offset];
        const m1 = this.buffer[offset + 1];
        const m2 = this.buffer[offset + 2];
        const m3 = this.buffer[offset + 3];
        const dataStart = offset + 4;
        for (let i = 0; i < payloadLen; i++) {
          const m = i % 4 === 0 ? m0 : i % 4 === 1 ? m1 : i % 4 === 2 ? m2 : m3;
          payload[i] = this.buffer[dataStart + i] ^ m;
        }
      } else {
        this.buffer.copy(payload, 0, offset, frameEnd);
      }
      this.buffer = this.buffer.subarray(frameEnd);

      if (opcode === 0x8) {
        this.close(1000);
        return;
      }
      if (opcode === 0x9) {
        try {
          this.socket.write(encodeWsFrame(0xa, payload));
        } catch {
          // A pong to a socket that is closing has no one to reach; its close event does the cleanup.
        }
        continue;
      }
      if (opcode === 0xa) continue;

      if (isData) {
        this.fragments.push(payload);
        this.fragmentBytes += payloadLen;
        if (fin) {
          const full = this.fragments.length === 1 ? this.fragments[0] : Buffer.concat(this.fragments);
          this.fragments = [];
          this.fragmentBytes = 0;
          this.onMessageCb?.(full.toString("utf8"));
          // The callback may have closed the socket (e.g. a rejected pre-auth request).
          if (this.closed) return;
        }
      }
    }
  }
}

/** The handshake headers an accepted WebSocket upgrade passed the allow-lists with. */
export type WsHandshake = { origin: string | undefined; host: string | undefined };

export function createLoopbackWsServer(
  onConnect: (peer: WsPeer, handshake: WsHandshake) => void,
  opts: { staticWebDir?: string; port?: number } = {},
): Promise<{ server: http.Server; port: number; url: string; httpUrl: string }> {
  return new Promise((resolve, reject) => {
    const webRoot = opts.staticWebDir ? path.resolve(opts.staticWebDir) : null;
    // Set in the listen() callback; no request can arrive before the socket is bound.
    let port = 0;
    const server = http.createServer((req, res) => {
      const headers = staticSecurityHeaders(port);
      if (!isAllowedHost(req.headers.host, port)) {
        res.writeHead(403, { ...headers, "Content-Type": "text/plain" });
        res.end("Forbidden");
        return;
      }
      if (webRoot && req.method === "GET" && fs.existsSync(webRoot)) {
        const found = resolveStaticFile(webRoot, (req.url || "/").split("?")[0]);
        if (found.status === 200) {
          res.writeHead(200, { ...headers, "Content-Type": found.contentType });
          const stream = fs.createReadStream(found.file);
          stream.on("error", () => res.destroy());
          stream.pipe(res);
          return;
        }
        res.writeHead(found.status, { ...headers, "Content-Type": "text/plain" });
        res.end(found.status === 400 ? "Bad Request" : "Not Found");
        return;
      }
      res.writeHead(426, { ...headers, "Content-Type": "text/plain" });
      res.end("Upgrade Required");
    });

    server.on("upgrade", (req, socket, head) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath !== "/rpc") {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (!isAllowedHost(req.headers.host, port) || !isAllowedOrigin(req.headers.origin, port)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const key = req.headers["sec-websocket-key"];
      if (typeof key !== "string" || !key.trim()) {
        socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const accept = createHash("sha1")
        .update(key.trim() + WS_GUID)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const peer = new WsPeer(socket, head);
      onConnect(peer, { origin: req.headers.origin, host: req.headers.host });
    });

    server.on("error", error => {
      if (!opts.port || port) return reject(error);
      opts = { ...opts, port: 0 };
      server.listen(0, "127.0.0.1");
    });
    server.on("listening", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(Error("Failed to bind loopback WebSocket server"));
        return;
      }
      port = addr.port;
      resolve({
        server,
        port,
        url: `ws://127.0.0.1:${port}/rpc`,
        httpUrl: `http://127.0.0.1:${port}`,
      });
    });
    server.listen(opts.port ?? 0, "127.0.0.1");
  });
}
