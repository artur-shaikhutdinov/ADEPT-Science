import * as fs from "node:fs";
import { DESKTOP_ORIGIN, resolveStaticFile, staticSecurityHeaders } from "../../server/src/ws.ts";

/**
 * The desktop renderer is served from a privileged `adept://app` scheme instead of `file://` (SEC-02, #49), so it has
 * a real origin (`adept://app`) that the host's WebSocket Origin allow-list can name exactly, and `file://` no longer
 * has to be trusted. This module has no Electron import so the request mapping can be unit-tested under Node.
 */
export const APP_SCHEME = "adept";
export const APP_HOST = "app";
export const APP_ORIGIN = DESKTOP_ORIGIN;
export const APP_ENTRY_URL = `${APP_ORIGIN}/index.html`;

/**
 * Privileges for `protocol.registerSchemesAsPrivileged`: `standard` gives the scheme an origin and relative URL
 * resolution, `secure` makes it a secure context (IndexedDB, module workers for pdf.js), `supportFetchAPI` lets the
 * renderer `fetch`/`import()` its own files. No `bypassCSP`, `corsEnabled` or service workers.
 */
export const APP_SCHEME_PRIVILEGES = {
  standard: true,
  secure: true,
  supportFetchAPI: true,
  codeCache: true,
} as const;

/** The `ws://` port the renderer will connect to, for the response CSP's `connect-src`. */
export function wsPortOf(wsUrl: string): number {
  const port = Number(new URL(wsUrl).port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`Invalid host WebSocket URL: ${wsUrl}`);
  return port;
}

function plain(status: number, text: string, headers: Record<string, string>): Response {
  return new Response(text, { status, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
}

/**
 * Answers one `adept:` request from the built apps/web files in `webRoot`. Only host `app` and GET/HEAD are served;
 * a malformed %-sequence is 400, a path outside `webRoot`, a directory or a missing file is 404. Every response carries
 * the same security headers as the host's static HTTP, with `connect-src` narrowed to the host's port.
 */
export async function appProtocolResponse(
  webRoot: string,
  request: { url: string; method: string },
  wsPort: number,
): Promise<Response> {
  const headers = staticSecurityHeaders(wsPort);
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return plain(400, "Bad Request", headers);
  }
  if (url.protocol !== `${APP_SCHEME}:` || url.host !== APP_HOST) return plain(404, "Not Found", headers);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return plain(405, "Method Not Allowed", { ...headers, Allow: "GET, HEAD" });
  }
  // `url.pathname` keeps %-escapes, so `%2e%2e`, `%2f` and `%5c` are decoded and checked by resolveStaticFile.
  const found = resolveStaticFile(webRoot, url.pathname || "/");
  if (found.status !== 200) return plain(found.status, found.status === 400 ? "Bad Request" : "Not Found", headers);
  const body = request.method === "HEAD" ? null : await fs.promises.readFile(found.file);
  return new Response(body, { status: 200, headers: { ...headers, "Content-Type": found.contentType } });
}
