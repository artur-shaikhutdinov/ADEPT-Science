import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PROTOCOL_VERSION } from "../packages/contracts/src/index.ts";
import {
  HostClient,
  HostServer,
  isAllowedHost,
  isAllowedOrigin,
  sessionTokenMatches,
} from "../apps/server/src/index.ts";

// SEC-02 (#49) and SEC-03 (#50): the host's pre-authentication perimeter.

test("Origin and Host allow-lists are exact matches (SEC-02 decision table)", () => {
  const port = 41234;
  const origins: Array<[string | undefined, boolean]> = [
    [`http://127.0.0.1:${port}`, true],
    [`http://localhost:${port}`, true],
    ["adept://app", true],
    [undefined, true], // no Origin: a local non-browser process, still has to present the token
    ["file://", false], // the desktop loads from adept://app since #49
    ["null", false],
    ["", false],
    ["adept://x", false],
    ["adept://app.evil", false],
    ["adept://app/", false],
    ["file:///C:/evil.html", false],
    [`http://127.0.0.1:${port + 1}`, false],
    [`http://localhost:${port + 1}`, false],
    [`https://127.0.0.1:${port}`, false],
    [`http://[::1]:${port}`, false],
    [`http://127.0.0.1:${port}.evil.example`, false],
    ["http://127.0.0.1", false],
    ["https://evil.example", false],
    [`http://evil.example:${port}`, false],
  ];
  for (const [origin, allowed] of origins) {
    assert.equal(isAllowedOrigin(origin, port), allowed, `Origin ${JSON.stringify(origin)}`);
  }

  const hosts: Array<[string | undefined, boolean]> = [
    [`127.0.0.1:${port}`, true],
    [`localhost:${port}`, true],
    [`LOCALHOST:${port}`, true], // host names are case-insensitive
    [undefined, false],
    ["", false],
    ["127.0.0.1", false],
    [`127.0.0.1:${port + 1}`, false],
    [`[::1]:${port}`, false],
    [`evil.example:${port}`, false],
    [`127.0.0.1:${port}.evil.example`, false],
  ];
  for (const [host, allowed] of hosts) {
    assert.equal(isAllowedHost(host, port), allowed, `Host ${JSON.stringify(host)}`);
  }
});

test("session token comparison is constant-time and rejects non-strings (SEC-03)", () => {
  const token = "a".repeat(64);
  assert.equal(sessionTokenMatches(token, token), true);
  assert.equal(sessionTokenMatches("a".repeat(63) + "b", token), false);
  assert.equal(sessionTokenMatches("a".repeat(63), token), false, "shorter token");
  assert.equal(sessionTokenMatches("a".repeat(65), token), false, "longer token");
  assert.equal(sessionTokenMatches("", token), false);
  for (const bad of [undefined, null, 0, 1, true, {}, [token], { toString: () => token }]) {
    assert.equal(sessionTokenMatches(bad, token), false, `non-string ${typeof bad}`);
  }
});

type WsProbe = {
  ws: WebSocket;
  messages: any[];
  opened: Promise<void>;
  closed: Promise<{ code: number; atMs: number }>;
};

function openWs(url: string): WsProbe {
  const ws = new WebSocket(url);
  const messages: any[] = [];
  ws.addEventListener("message", ev => {
    if (typeof ev.data === "string") messages.push(JSON.parse(ev.data));
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket error before open")), { once: true });
  });
  const start = Date.now();
  const closed = new Promise<{ code: number; atMs: number }>(resolve => {
    ws.addEventListener("close", ev => resolve({ code: ev.code, atMs: Date.now() - start }), { once: true });
  });
  return { ws, messages, opened, closed };
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`Timed out: ${what}`)), ms)),
  ]);
}

test("only host.hello is accepted before authentication, within a deadline and a 64 KiB frame limit (SEC-02)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec02-preauth-"));
  const hostDir = path.join(base, "host");
  const server = new HostServer(hostDir, {}, { preAuthTimeoutMs: 400 });
  await server.listen();
  t.after(async () => {
    await server.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
  });
  const hello = (token: unknown) =>
    JSON.stringify({
      kind: "req",
      id: "h1",
      method: "host.hello",
      params: { protocolVersion: PROTOCOL_VERSION, token },
    });

  await t.test("silence past the deadline closes the socket", async () => {
    const p = openWs(server.wsUrl);
    await p.opened;
    const closed = await withTimeout(p.closed, 5000, "deadline close");
    assert.ok(closed.atMs >= 300, `closed too early (${closed.atMs} ms)`);
    assert.equal(closed.code, 1008);
  });

  await t.test("a method other than host.hello first gets UNAUTHORIZED and the socket is closed", async () => {
    const p = openWs(server.wsUrl);
    await p.opened;
    p.ws.send(JSON.stringify({ kind: "req", id: "r1", method: "host.projects.list", params: {} }));
    const closed = await withTimeout(p.closed, 2000, "close after non-hello");
    assert.equal(closed.code, 1008, "pre-auth rejection is a policy violation");
    assert.equal(p.messages.length, 1);
    assert.equal(p.messages[0].id, "r1");
    assert.equal(p.messages[0].ok, false);
    assert.equal(p.messages[0].failure.code, "UNAUTHORIZED");
  });

  await t.test("a ping before host.hello closes the socket without a pong", async () => {
    const p = openWs(server.wsUrl);
    await p.opened;
    p.ws.send(JSON.stringify({ kind: "ping", ts: 1 }));
    const closed = await withTimeout(p.closed, 2000, "close after pre-auth ping");
    assert.equal(closed.code, 1008);
    assert.deepEqual(p.messages, []);
  });

  await t.test("a frame that is not JSON before host.hello closes the socket with 1008", async () => {
    const p = openWs(server.wsUrl);
    await p.opened;
    p.ws.send("not json");
    const closed = await withTimeout(p.closed, 2000, "close after pre-auth garbage");
    assert.equal(closed.code, 1008);
    assert.deepEqual(p.messages, []);
  });

  await t.test("a wrong or non-string token is rejected and the socket is closed", async () => {
    for (const token of ["wrong-token", server.token.slice(1), 42, null]) {
      const p = openWs(server.wsUrl);
      await p.opened;
      p.ws.send(hello(token));
      const closed = await withTimeout(p.closed, 2000, `close after bad token ${String(token)}`);
      assert.equal(closed.code, 1008);
      assert.equal(p.messages.length, 1);
      assert.equal(p.messages[0].failure.code, "UNAUTHORIZED");
    }
  });

  await t.test("an oversized pre-auth frame closes the socket with 1009", async () => {
    const p = openWs(server.wsUrl);
    await p.opened;
    p.ws.send(hello(server.token).replace('"h1"', `"${"x".repeat(70 * 1024)}"`));
    const closed = await withTimeout(p.closed, 2000, "close after oversized frame");
    assert.equal(closed.code, 1009);
    assert.deepEqual(p.messages, []);
  });

  await t.test("after host.hello the deadline is cleared and large frames are accepted", async () => {
    const p = openWs(server.wsUrl);
    await p.opened;
    p.ws.send(hello(server.token));
    await withTimeout(
      new Promise<void>(resolve => {
        const tick = () => (p.messages.length ? resolve() : setTimeout(tick, 10));
        tick();
      }),
      2000,
      "hello response",
    );
    assert.equal(p.messages[0].ok, true);
    // 200 KiB request: above the pre-auth limit, far below the authenticated one.
    p.ws.send(
      JSON.stringify({ kind: "req", id: "big", method: "host.projects.list", params: { pad: "y".repeat(200 * 1024) } }),
    );
    await new Promise(resolve => setTimeout(resolve, 800)); // twice the pre-auth deadline
    assert.equal(p.ws.readyState, WebSocket.OPEN, "authenticated socket must stay open");
    assert.ok(
      p.messages.some(m => m.id === "big" && m.ok === true),
      "large request answered",
    );
    p.ws.close();
    await p.closed;
  });

  await t.test("HostClient still connects over WebSocket and IPC", async () => {
    const ws = await HostClient.connect({ hostDir, transport: "ws", clientKind: "web" });
    const ipc = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "cli" });
    await ws.client.request("host.projects.list", {});
    await ipc.client.request("host.projects.list", {});
    ws.client.close();
    ipc.client.close();
  });
});

function rawGet(
  httpUrl: string,
  target: string,
  host?: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const u = new URL(httpUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: u.hostname, port: Number(u.port), method: "GET", path: target, headers: host ? { Host: host } : {} },
      res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", chunk => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("request timed out")));
    req.end();
  });
}

test("static HTTP checks the Host header and sends security headers (SEC-02)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec02-http-"));
  const hostDir = path.join(base, "host");
  const webDir = path.join(base, "web");
  fs.mkdirSync(path.join(webDir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><h1>ADEPT_WEB_OK</h1>");
  fs.writeFileSync(path.join(webDir, "assets", "app.js"), "console.log(1)");
  fs.writeFileSync(path.join(webDir, "assets", "app.css"), "body{}");
  const server = new HostServer(hostDir, {}, { staticWebDir: webDir });
  const info = await server.listen();
  t.after(async () => {
    await server.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
  });
  const port = info.wsPort;

  for (const target of ["/", "/index.html", "/assets/app.js", "/assets/app.css"]) {
    const res = await rawGet(info.httpUrl, target);
    assert.equal(res.status, 200, target);
    assert.equal(res.headers["cache-control"], "no-store", target);
    assert.equal(res.headers["x-content-type-options"], "nosniff", target);
    assert.equal(res.headers["x-frame-options"], "DENY", target);
    assert.equal(res.headers["referrer-policy"], "no-referrer", target);
    assert.equal(res.headers["cross-origin-opener-policy"], "same-origin", target);
    assert.equal(res.headers["cross-origin-resource-policy"], "same-origin", target);
    const csp = String(res.headers["content-security-policy"] ?? "");
    assert.match(csp, /frame-ancestors 'none'/, target);
    assert.match(csp, /default-src 'self'/, target);
    assert.match(csp, /object-src 'none'/, target);
    const connect =
      csp
        .split(";")
        .map(s => s.trim())
        .find(s => s.startsWith("connect-src")) ?? "";
    assert.equal(
      connect,
      `connect-src ws://127.0.0.1:${port} ws://localhost:${port} http://127.0.0.1:${port} http://localhost:${port}`,
      `${target}: connect-src limited to the host's own port`,
    );
  }
  assert.equal((await rawGet(info.httpUrl, "/", `localhost:${port}`)).status, 200, "localhost Host");

  // DNS rebinding: a foreign Host header is refused before any file is served.
  for (const host of [`evil.example:${port}`, "127.0.0.1", `127.0.0.1:${port + 1}`]) {
    const res = await rawGet(info.httpUrl, "/", host);
    assert.equal(res.status, 403, `Host ${host}`);
    assert.doesNotMatch(res.body, /ADEPT_WEB_OK/);
  }
});
