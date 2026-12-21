import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  APP_ENTRY_URL,
  APP_ORIGIN,
  APP_SCHEME_PRIVILEGES,
  appProtocolResponse,
  wsPortOf,
} from "../apps/desktop/src/app-protocol.ts";
import { isAllowedOrigin } from "../apps/server/src/index.ts";

// SEC-02 (#49): the desktop renderer is served from adept://app; only the built apps/web files are reachable.

test("adept://app serves only the web root, with the host's security headers", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-app-protocol-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const webRoot = path.join(base, "web");
  fs.mkdirSync(path.join(webRoot, "assets"), { recursive: true });
  fs.writeFileSync(path.join(webRoot, "index.html"), "<!doctype html><title>ADEPT</title>");
  fs.writeFileSync(path.join(webRoot, "app.js"), "console.log(1)");
  fs.writeFileSync(path.join(webRoot, "pdf.worker.mjs"), "export {}");
  fs.writeFileSync(path.join(webRoot, "assets", "a b.svg"), "<svg/>");
  fs.writeFileSync(path.join(base, "secret.txt"), "outside the web root");
  const port = 43210;
  const get = (url: string, method = "GET") => appProtocolResponse(webRoot, { url, method }, port);

  assert.equal(APP_ORIGIN, "adept://app");
  assert.equal(APP_ENTRY_URL, "adept://app/index.html");
  assert.equal(isAllowedOrigin(APP_ORIGIN, port), true, "the host allow-list names this origin");
  assert.equal(isAllowedOrigin("file://", port), false, "file:// is no longer trusted");
  assert.deepEqual(APP_SCHEME_PRIVILEGES, { standard: true, secure: true, supportFetchAPI: true, codeCache: true });

  const index = await get("adept://app/index.html");
  assert.equal(index.status, 200);
  assert.equal(index.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(await index.text(), "<!doctype html><title>ADEPT</title>");
  const csp = index.headers.get("content-security-policy") ?? "";
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, new RegExp(`connect-src ws://127\\.0\\.0\\.1:${port} ws://localhost:${port} `));
  assert.doesNotMatch(csp, /:\*/, "no wildcard ports");
  assert.equal(index.headers.get("x-content-type-options"), "nosniff");
  assert.equal(index.headers.get("x-frame-options"), "DENY");
  assert.equal(index.headers.get("cache-control"), "no-store");

  assert.equal((await get("adept://app/")).status, 200, "/ is index.html");
  assert.equal((await get("adept://app/index.html?x=1#y")).status, 200, "query and hash are ignored");
  assert.equal((await get("adept://app/app.js")).headers.get("content-type"), "application/javascript; charset=utf-8");
  assert.equal(
    (await get("adept://app/pdf.worker.mjs")).headers.get("content-type"),
    "application/javascript; charset=utf-8",
  );
  assert.equal(await (await get("adept://app/assets/a%20b.svg")).text(), "<svg/>");
  const head = await get("adept://app/app.js", "HEAD");
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");

  const status = async (url: string, method = "GET") => (await get(url, method)).status;
  // Traversal in every spelling stays inside the web root (the URL parser folds plain `..`; the rest is decoded).
  for (const url of [
    "adept://app/../secret.txt",
    "adept://app/%2e%2e/secret.txt",
    "adept://app/assets/%2e%2e%2f%2e%2e%2fsecret.txt",
    "adept://app/..%2fsecret.txt",
    "adept://app/..%5csecret.txt",
    "adept://app/%2fetc%2fpasswd",
    `adept://app/${encodeURIComponent(path.join(base, "secret.txt"))}`,
    "adept://app/index.html%00.js",
    "adept://app/assets",
    "adept://app/missing.js",
  ]) {
    const res = await get(url);
    assert.equal(res.status, 404, url);
    assert.doesNotMatch(await res.text(), /outside the web root/, url);
    assert.ok(res.headers.get("content-security-policy"), `security headers on ${url}`);
  }
  assert.equal(await status("adept://app/%E0%A4%A"), 400, "malformed percent-encoding");
  assert.equal(await status("adept://app/%zz"), 400);
  assert.equal(await status("adept://other/index.html"), 404, "only host app");
  assert.equal(await status("adept://app.evil/index.html"), 404);
  assert.equal(await status("adept://app:8080/index.html"), 404);
  assert.equal(await status("file:///index.html"), 404);
  assert.equal(await status("adept://app/index.html", "POST"), 405);
});

test("wsPortOf reads the host port for the response CSP", () => {
  assert.equal(wsPortOf("ws://127.0.0.1:51234/rpc"), 51234);
  assert.throws(() => wsPortOf("ws://127.0.0.1/rpc"));
  assert.throws(() => wsPortOf("not a url"));
});

test("the storage migration copies the outbox the web app actually uses", async () => {
  // storage-migration.ts imports electron, so compare its source with the web outbox constants instead of importing it.
  const { OUTBOX_DB_NAME, OUTBOX_STORE_NAME, OUTBOX_DB_VERSION } = await import("../apps/web/src/store/outbox.ts");
  const source = fs.readFileSync(new URL("../apps/desktop/src/storage-migration.ts", import.meta.url), "utf8");
  const declared = source.match(/export const OUTBOX_DB = (\{.*\});/);
  assert.ok(declared, "OUTBOX_DB literal");
  const db = Function(`return ${declared[1]}`)();
  assert.deepEqual(db, {
    name: OUTBOX_DB_NAME,
    version: OUTBOX_DB_VERSION,
    store: OUTBOX_STORE_NAME,
    keyPath: ["projectId", "requestId"],
  });
  const outboxSource = fs.readFileSync(new URL("../apps/web/src/store/outbox.ts", import.meta.url), "utf8");
  assert.match(outboxSource, /createObjectStore\(STORE_NAME, \{ keyPath: \["projectId", "requestId"\] \}\)/);
  assert.match(outboxSource, /createIndex\("byProject", "projectId", \{ unique: false \}\)/);
});
