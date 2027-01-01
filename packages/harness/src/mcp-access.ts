import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { once } from "node:events";
import path from "node:path";
import os from "node:os";

export type McpScope = {
  projectId: string;
  sessionId: string;
  threadId: string | null;
  parentSessionId: string | null;
  worktreeId: string | null;
};
const active = new WeakMap<object, () => void>();
export function revokeScienceAccess(transport: object) {
  active.get(transport)?.();
  active.delete(transport);
}

// One local control socket per transport incarnation. The science process
// may claim it once. The token is never part of the shared project config.
export async function scienceAccess(transport: object, scope: McpScope, allowed: () => boolean) {
  revokeScienceAccess(transport);
  let socketDir: string | undefined;
  let endpoint: string;
  if (process.platform === "win32") {
    endpoint = "\\\\.\\pipe\\adept-" + randomBytes(12).toString("hex");
  } else {
    const baseTmp = os.tmpdir().length > 50 ? "/tmp" : os.tmpdir();
    socketDir = fs.mkdtempSync(path.join(baseTmp, "adept-mcp-"));
    fs.chmodSync(socketDir, 0o700);
    endpoint = path.join(socketDir, "s.sock");
  }
  const cleanupDir = () => {
    if (!socketDir) return;
    try {
      fs.rmSync(socketDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of the per-session socket directory on revoke or listen failure.
    }
  };
  // A fixed prefix avoids buffering arbitrary hexadecimal stream suffixes as possible key fragments.
  const token = "ADEPT_MCP_v1_" + randomBytes(32).toString("hex");
  const identity = JSON.stringify(scope);
  const sockets = new Set<net.Socket>();
  let owner: net.Socket | undefined;
  let revoked = false;
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    socket.setTimeout(5000, () => socket.destroy());
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (data: string) => {
      buf += data;
      if (buf.length > 16384 || revoked) return socket.destroy();
      while (buf.includes("\n")) {
        const index = buf.indexOf("\n");
        const message = buf.slice(0, index);
        buf = buf.slice(index + 1);
        if (!owner) {
          const expected = Buffer.from(token + ":" + identity);
          const got = Buffer.from(message);
          if (got.length !== expected.length || !timingSafeEqual(got, expected)) return socket.destroy();
          owner = socket;
          socket.setTimeout(0);
          socket.write("ready\n");
        } else if (socket === owner && message === "check" && allowed()) socket.write("ok\n");
        else return socket.destroy();
      }
    });
  });
  server.maxConnections = 8;
  try {
    server.listen(endpoint);
    await once(server, "listening");
    if (process.platform !== "win32") {
      fs.chmodSync(endpoint, 0o600);
    }
  } catch (err) {
    try {
      server.close();
    } catch {
      // Ignore close error on a server that failed to listen.
    }
    cleanupDir();
    throw err;
  }
  const revoke = () => {
    if (revoked) return;
    revoked = true;
    for (const socket of sockets) socket.destroy();
    server.close();
    cleanupDir();
  };
  server.on("error", () => {
    // Post-listen socket/pipe errors revoke access instead of crashing the host daemon.
    revoke();
  });
  server.unref();
  active.set(transport, revoke);
  return { ADEPT_MCP_ENDPOINT: endpoint, ADEPT_MCP_TOKEN: token, ADEPT_MCP_SCOPE: identity };
}
