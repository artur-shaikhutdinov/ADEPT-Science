import net from "node:net";
import { createInterface } from "node:readline";

export async function sessionGuard(env: NodeJS.ProcessEnv) {
  const { ADEPT_MCP_ENDPOINT: endpoint, ADEPT_MCP_TOKEN: token, ADEPT_MCP_SCOPE: scope } = env;
  for (const key of ["ADEPT_MCP_TOKEN", "ADEPT_MCP_ENDPOINT", "ADEPT_MCP_SCOPE"]) delete env[key];
  const denied = () => new Error("Science MCP session unavailable");
  if (!endpoint || !token || !scope) throw denied();
  const socket = net.createConnection(endpoint);
  socket.on("error", () => socket.destroy());
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  lines.on("error", () => socket.destroy());
  const iterator = lines[Symbol.asyncIterator]();
  async function exchange(request: string, expected: string) {
    if (socket.destroyed) throw denied();
    const timer = setTimeout(() => socket.destroy(), 5000);
    try {
      socket.write(request + "\n");
      if ((await iterator.next()).value !== expected) throw denied();
    } catch {
      socket.destroy();
      throw denied();
    } finally {
      clearTimeout(timer);
    }
  }
  await exchange(token + ":" + scope, "ready");
  socket.unref();
  let tail = Promise.resolve();
  return () => (tail = tail.then(() => exchange("check", "ok")));
}
