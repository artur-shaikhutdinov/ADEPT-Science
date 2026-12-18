import * as fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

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

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin || origin === "null") return true;
  if (origin.startsWith("file://") || origin.startsWith("adept://")) return true;
  try {
    const u = new URL(origin);
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1")
    );
  } catch {
    return false;
  }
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
    } catch {}
    this.handleClose();
  }

  private handleClose() {
    if (this.closed) return;
    this.closed = true;
    this.onCloseCb?.();
  }

  private onData(chunk: Buffer) {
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
        if (big > BigInt(MAX_FRAME_BYTES)) {
          this.close(1009);
          return;
        }
        payloadLen = Number(big);
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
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
          this.socket.write(encodeWsFrame(0xA, payload));
        } catch {}
        continue;
      }
      if (opcode === 0xA) continue;

      if (opcode === 0x1 || opcode === 0x0) {
        this.fragments.push(payload);
        if (fin) {
          const full = this.fragments.length === 1 ? this.fragments[0] : Buffer.concat(this.fragments);
          this.fragments = [];
          this.onMessageCb?.(full.toString("utf8"));
        }
      }
    }
  }
}

export function createLoopbackWsServer(
  onConnect: (peer: WsPeer) => void,
  opts: { staticWebDir?: string } = {},
): Promise<{ server: http.Server; port: number; url: string; httpUrl: string }> {
  return new Promise((resolve, reject) => {
    const webRoot = opts.staticWebDir ? path.resolve(opts.staticWebDir) : null;
    const server = http.createServer((req, res) => {
      if (webRoot && req.method === "GET" && fs.existsSync(webRoot)) {
        const rawPath = (req.url || "/").split("?")[0];
        let rel: string;
        try {
          // decodeURIComponent throws URIError on malformed %-sequences; an unauthenticated request
          // must never be able to terminate the host process.
          rel = decodeURIComponent(rawPath === "/" ? "/index.html" : rawPath).replace(/^\/+/, "");
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("Bad Request");
          return;
        }
        if (!rel) rel = "index.html";
        const full = path.resolve(webRoot, rel);
        const inside = path.relative(webRoot, full);
        if (!inside.startsWith("..") && !path.isAbsolute(inside) && fs.existsSync(full) && fs.statSync(full).isFile()) {
          const ext = path.extname(full).toLowerCase();
          res.writeHead(200, {
            "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          const stream = fs.createReadStream(full);
          stream.on("error", () => res.destroy());
          stream.pipe(res);
          return;
        }
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not Found");
        return;
      }
      res.writeHead(426, { "Content-Type": "text/plain" });
      res.end("Upgrade Required");
    });

    server.on("upgrade", (req, socket, head) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath !== "/rpc") {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (!isAllowedOrigin(req.headers.origin)) {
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
      const accept = createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const peer = new WsPeer(socket, head);
      onConnect(peer);
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(Error("Failed to bind loopback WebSocket server"));
        return;
      }
      resolve({
        server,
        port: addr.port,
        url: `ws://127.0.0.1:${addr.port}/rpc`,
        httpUrl: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}
