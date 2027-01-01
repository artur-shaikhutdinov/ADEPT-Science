import * as fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { builtFile } from "../../../packages/contracts/src/index.ts";
import { scrubString, sweepAgentFolders } from "../../../packages/harness/src/index.ts";
import { ignoreCurrentFolder } from "./current-folder.ts";
import { DAEMON_EXIT } from "./daemon-exit.ts";
import { HostServer, resolveHostDir } from "./host.ts";

// Before anything starts a program.
ignoreCurrentFolder();

function resolveStaticWebDir(): string | undefined {
  const dir = builtFile("web");
  return fs.existsSync(path.join(dir, "index.html")) ? dir : undefined;
}

const hostDir = resolveHostDir(process.argv[2]);
let server: HostServer | undefined;
let markStarted!: () => void;
const started = new Promise<void>(resolve => {
  markStarted = resolve;
});

/** Ends the process, but not before the host has stopped: a run that does not end would keep the process alive. */
async function stopAndExit(failed = false) {
  // A host that is still starting would open its ports after close().
  await started;
  try {
    await server?.close(failed);
  } catch (error) {
    console.error("Host stopped with an error: " + (error as Error).message);
    process.exit(DAEMON_EXIT.failed);
  }
  process.exit(process.exitCode ?? DAEMON_EXIT.stopped);
}

let stopping = false;
/** The stop runs once, whatever asks for it. */
function stopOnce(failed = false) {
  if (stopping) return;
  stopping = true;
  void stopAndExit(failed);
}

/** For the whole stop after an error: 5 s for the runs, and then the agents. */
const FAILED_STOP_LIMIT_MS = 10_000;
/** Of one error in the log: its message can be a whole text that somebody could not read. */
const LOGGED_ERROR_LIMIT = 10_000;
let hasFailed = false;
/**
 * An error that nobody has caught, also a rejected promise. The state of the host may be wrong, so it does not go on; the
 * next client starts a new one from the journal. It stops in order, so that the turns and the runs get their end there.
 */
process.on("uncaughtException", (error: unknown, origin) => {
  const text = (error instanceof Error && error.stack) || String(error);
  const scrubbed = scrubString(text, server?.secrets()).slice(0, LOGGED_ERROR_LIMIT);
  console.error(`${new Date().toISOString()} HOST_FAILED ${origin}: ${scrubbed}`);
  if (hasFailed) return;
  hasFailed = true;
  process.exitCode ??= DAEMON_EXIT.failed;
  // What went wrong may also keep the stop from its end.
  setTimeout(() => process.exit(), FAILED_STOP_LIMIT_MS);
  stopOnce(true);
});

let stopSignals = 0;
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(signal, () => {
    // With a second one the user does not want to wait any longer. SIGHUP does not count: systemd sends it together with
    // the SIGTERM when a login session ends, and the two can arrive in any order.
    if (signal !== "SIGHUP" && ++stopSignals > 1) process.exit(DAEMON_EXIT.failed);
    stopOnce();
  });
}

try {
  server = new HostServer(
    hostDir,
    {},
    {
      staticWebDir: resolveStaticWebDir(),
      daemonEntry: fileURLToPath(import.meta.url),
      wsPort: Number(process.argv[3]) || undefined,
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
  // Only here, not in HostServer, which most tests start in their own process. Nobody waits for it.
  void sweepAgentFolders();
} catch (error) {
  const message = (error as Error).message;
  const locked = /database is (locked|busy)/i.test(message);
  console.error(message);
  process.exitCode = locked ? DAEMON_EXIT.locked : DAEMON_EXIT.failed;
  // Before the host stops, which can take a while. The process must not end while the message is still on its way.
  if (process.send && process.connected && !locked) {
    await new Promise<void>(resolve => {
      // Older launchers do not acknowledge startup diagnostics.
      const timer = setTimeout(done, 1000);
      function done() {
        clearTimeout(timer);
        process.off("disconnect", done);
        resolve();
      }
      process.once("disconnect", done);
      process.send!(message, (error: Error | null) => {
        if (error) done();
      });
    });
  }
  markStarted();
  // An open port, or an agent of a restored project, would keep the process alive, and with it the lock of the folder.
  await stopAndExit();
}
markStarted();
