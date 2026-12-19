import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { HostClient, HostServer } from "../apps/server/src/index.ts";

/** Raw GET that keeps the request target byte-for-byte (fetch/URL would normalise it). */
function rawGet(httpUrl: string, target: string): Promise<{ status: number; body: string }> {
  const u = new URL(httpUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: Number(u.port), method: "GET", path: target }, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("request timed out")));
    req.end();
  });
}

test("malformed percent-encoding in the static HTTP path returns 400 and never terminates the host (SEC-01)", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-sec01-"));
  const hostDir = path.join(base, "host");
  const webDir = path.join(base, "web");
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><h1>ADEPT_WEB_OK</h1>");

  const server = new HostServer(hostDir, {}, { staticWebDir: webDir });
  const info = await server.listen();
  t.after(async () => {
    await server.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
  });

  // Every one of these makes decodeURIComponent throw a URIError; none of them carries a session token.
  for (const target of ["/%E0%A4%A", "/%", "/%zz", "/%C0%AF", "/assets/%E0%A4%A/x.js", "/%E0%A4%A?x=1"]) {
    const res = await rawGet(info.httpUrl, target);
    assert.equal(res.status, 400, `expected 400 for ${target}`);
    assert.equal(res.body, "Bad Request");
  }

  // The host must still be alive and serving, over HTTP and over the authenticated WebSocket RPC.
  const ok = await rawGet(info.httpUrl, "/");
  assert.equal(ok.status, 200);
  assert.match(ok.body, /ADEPT_WEB_OK/);
  assert.equal((await rawGet(info.httpUrl, "/../secret.txt")).status, 404);

  const { client } = await HostClient.connect({ hostDir, transport: "ws", clientKind: "web" });
  t.after(() => client.close());
  await client.request("host.projects.list", {});
});
