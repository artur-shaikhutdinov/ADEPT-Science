import * as fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DAEMON_EXIT } from "./daemon-exit.ts";
import { HostServer, resolveHostDir } from "./host.ts";

function resolveStaticWebDir(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, "web"),
    path.resolve(here, "../../../dist/web"),
    path.resolve(process.cwd(), "dist/web"),
  ];
  return candidates.find(dir => fs.existsSync(path.join(dir, "index.html")));
}

const hostDir = resolveHostDir(process.argv[2]);
try {
  const server = new HostServer(
    hostDir,
    {},
    {
      staticWebDir: resolveStaticWebDir(),
      daemonEntry: fileURLToPath(import.meta.url),
    },
  );
  // FUN-03: reopen remembered projects while the host lock is held and before any client can connect.
  try {
    server.restoreProjects();
  } catch (error) {
    console.error("Project restore failed: " + (error as Error).message);
  }
  await server.listen();
  process.disconnect?.();
} catch (error) {
  const message = (error as Error).message;
  const locked = /database is (locked|busy)/i.test(message);
  if (process.send && !locked) process.send(message);
  console.error(message);
  process.exitCode = locked ? DAEMON_EXIT.locked : DAEMON_EXIT.failed;
  process.disconnect?.();
}
