import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import {
  createLoopbackWsServer,
  HostClient,
  readHostConnectionInfo,
  type WsHandshake,
  type WsPeer,
} from "../apps/server/src/index.ts";
import type { RpcReqFrame, RpcResFrame } from "../packages/contracts/src/index.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

type Wait<T> = {
  /** How long to wait, and with `progress` how long without any. */
  ms: number;
  /** What changes while the work goes on. */
  progress?: (value: T) => unknown;
  /** The limit for all of it. */
  maxMs?: number;
};

export async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  label: string,
  { ms, progress, maxMs = ms }: Wait<T> = { ms: 30_000 },
): Promise<T> {
  let last: T | undefined;
  let seen: unknown;
  const start = Date.now();
  let since = start;
  while (Date.now() < Math.min(since + ms, start + maxMs)) {
    last = await read();
    if (matches(last)) return last;
    const now = progress?.(last);
    if (now !== seen) {
      seen = now;
      since = Date.now();
    }
    await pause(30);
  }
  const waited = Math.round((Date.now() - start) / 1000);
  throw Error(`${label} timed out after ${waited} s. Last observation: ${JSON.stringify(last)}`);
}

/**
 * The oscillator sample starts Python six times, which takes 30 s and more on a busy computer. The app names each step, so
 * wait as long as the steps go on. The host ends a Python that needs more than 60 s; its error comes before this limit.
 */
export const OSCILLATOR_SAMPLE: Wait<{ sampleAnnounce: string | null }> = {
  ms: 70_000,
  progress: s => s.sampleAnnounce,
  maxMs: 180_000,
};

export async function cli(
  hostDir: string,
  root: string,
  method: string,
  args: string[] = [],
  envExtra: Record<string, string> = {},
) {
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [CLI, method, root, ...args], {
      timeout: 35000,
      env: { ...process.env, ADEPT_HOST_DIR: hostDir, ...envExtra },
      windowsHide: true,
    });
    return { status: 0, value: stdout.trim() ? JSON.parse(stdout) : null };
  } catch (e: any) {
    if (e.code !== 1) throw e;
    return { status: 1, value: JSON.parse(String(e.stderr || "").trim()) };
  }
}

export async function hostCall(
  hostDir: string,
  method: string,
  params: Record<string, unknown> = {},
  projectId?: string,
) {
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  try {
    return await client.requestByName(method, params, projectId ? { projectId } : undefined);
  } finally {
    client.close();
  }
}

/**
 * On Linux, Chromium converts file paths with the process locale. Under a non-UTF-8 locale such as `C` (common in
 * containers), a profile path with non-ASCII characters (these suites use Cyrillic temporary directories on purpose)
 * cannot be converted: IndexedDB and Local Storage then fail with "Internal error opening backing store" and every
 * step that needs them fails (FUN-01, #57). The suites test the app, not the container's locale, so the Electron child
 * gets `C.UTF-8` in that case. The app itself falls back to an in-memory outbox and warns (apps/web/src/store/outbox.ts).
 */
export function utf8LocaleForChromium(env: Record<string, string | undefined>): Record<string, string> {
  if (process.platform !== "linux") return {};
  const effective = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  if (/utf-?8/i.test(effective)) return {};
  console.error(
    `Electron suites: locale "${effective || "unset"}" is not UTF-8; starting Electron with LC_ALL=C.UTF-8`,
  );
  return { LC_ALL: "C.UTF-8" };
}

/** Runs test/seed-legacy-storage.cjs: leaves `seed` in `profile` at the old file:// origin (#49). */
export async function seedLegacyStorage(
  profile: string,
  seed: { local: Record<string, string>; outbox: Record<string, unknown>[] },
) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ADEPT_PROFILE: profile,
    ADEPT_LEGACY_SEED: JSON.stringify(seed),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  Object.assign(env, utf8LocaleForChromium(env));
  const electron = createRequire(import.meta.url)("electron");
  const child = spawn(electron, [path.resolve("test/seed-legacy-storage.cjs")], {
    env: env as NodeJS.ProcessEnv,
    stdio: "inherit",
    windowsHide: true,
  });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, "legacy storage seed");
}

export async function desktop(
  profile: string,
  project: string,
  base: string,
  opts: { hostDir?: string; wsUrl?: string; token?: string } = {},
) {
  const folder = fs.mkdtempSync(path.join(base, "driver-"));
  const env: Record<string, string | undefined> = {
    ...process.env,
    ADEPT_PROJECT: project,
    ADEPT_PROFILE: profile,
    ADEPT_DRIVER: folder,
    ...(opts.hostDir ? { ADEPT_HOST_DIR: opts.hostDir } : {}),
    ...(opts.wsUrl ? { ADEPT_WS_URL: opts.wsUrl } : {}),
    ...(opts.token ? { ADEPT_HOST_TOKEN: opts.token } : {}),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  Object.assign(env, utf8LocaleForChromium(env));
  const electron = createRequire(import.meta.url)("electron");
  const child = spawn(electron, [path.resolve("test/desktop-driver.cjs")], {
    env: env as NodeJS.ProcessEnv,
    stdio: "inherit",
    windowsHide: true,
  });
  const exited = once(child, "exit");
  let sequence = 0;

  async function run(action: string, payload?: unknown) {
    const file = path.join(folder, ++sequence + ".json");
    fs.writeFileSync(file + ".tmp", JSON.stringify({ action, payload }));
    fs.renameSync(file + ".tmp", file);
    await until(
      async () => {
        if (child.exitCode !== null || child.signalCode) {
          throw Error("Electron exited while waiting for " + action);
        }
        return fs.existsSync(file + ".reply");
      },
      Boolean,
      action,
    );
    const result = JSON.parse(fs.readFileSync(file + ".reply", "utf8"));
    assert.ok(!result.error, result.error);
    return result;
  }

  return {
    folder,
    run,
    state: (matches: (s: any) => boolean, label: string, wait?: Wait<any>) =>
      until(() => run("read"), matches, label, wait),
    async close() {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          await run("close");
        } catch (err) {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill();
            throw err;
          }
        }
      }
      await exited;
    },
  };
}

/**
 * Copy what can be copied. A host that is still closing deletes files meanwhile (SQLite's -wal, the lock) and holds others
 * open; one such file must not cost the rest. Returns what was left out.
 */
function copyTree(from: string, to: string): string[] {
  const skipped: string[] = [];
  const attempt = (source: string, copy: () => void) => {
    try {
      copy();
    } catch (err) {
      skipped.push(`${source} (${(err as NodeJS.ErrnoException).code})`);
    }
  };
  attempt(from, () => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const source = path.join(from, entry.name);
      const target = path.join(to, entry.name);
      if (entry.isDirectory()) skipped.push(...copyTree(source, target));
      else if (entry.isSymbolicLink()) attempt(source, () => fs.symlinkSync(fs.readlinkSync(source), target));
      else if (entry.isFile()) attempt(source, () => fs.copyFileSync(source, target));
    }
  });
  return skipped;
}

/**
 * Remove a suite's temporary directory. When the suite failed and ADEPT_FAILED_ARTIFACTS names a directory (CI sets it),
 * copy it there first, so the Electron profile (IndexedDB, Local Storage, logs), the host directory and the project can
 * be inspected after the run (FUN-01, #57).
 */
export function removeTestDir(dir: string, failed: boolean) {
  const keep = process.env.ADEPT_FAILED_ARTIFACTS;
  if (failed && keep) {
    try {
      const target = path.join(keep, path.basename(dir));
      const skipped = copyTree(dir, target);
      console.error(`Kept the failed suite's files in ${target}`);
      if (skipped.length) console.error(`Not kept: ${skipped.join(", ")}`);
    } catch (err) {
      console.error(`Could not keep the failed suite's files: ${(err as Error).message}`);
    }
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  } catch (err) {
    // Thrown from the suite's `finally`, this would replace the error that failed the suite.
    if (!failed) throw err;
    console.error(`Could not remove ${dir}: ${(err as Error).message}`);
  }
}

// Protocol-v1 WS + IPC relay forwarding frames to the real HostServer in hostDir.
export async function relay(hostDir: string) {
  const hooks = {
    before: async (_req: RpcReqFrame, _source: "ws" | "ipc"): Promise<boolean> => true,
    after: async (_req: RpcReqFrame, _res: RpcResFrame, _source: "ws" | "ipc"): Promise<boolean> => true,
  };

  const ipcEndpoint =
    process.platform === "win32"
      ? `\\\\.\\pipe\\adept-relay-${randomUUID().replace(/-/g, "")}`
      : path.join(os.tmpdir(), `adept-relay-${randomUUID().slice(0, 16)}.sock`);

  const activeSockets = new Set<() => void>();

  function bridgeConnection(
    source: "ws" | "ipc",
    sendDown: (text: string) => void,
    closeDown: () => void,
    onDownMessage: (cb: (text: string) => void) => void,
    onDownClose: (cb: () => void) => void,
  ) {
    let upstream: net.Socket | null = null;
    let closed = false;
    const inflight = new Map<string, RpcReqFrame>();
    const pendingUp: string[] = [];

    const teardown = () => {
      if (closed) return;
      closed = true;
      activeSockets.delete(teardown);
      try {
        upstream?.destroy();
      } catch {}
      try {
        closeDown();
      } catch {}
    };
    activeSockets.add(teardown);

    const ensureUpstream = () => {
      if (upstream || closed) return;
      let info;
      try {
        info = readHostConnectionInfo(hostDir);
      } catch {
        teardown();
        return;
      }
      const sock = net.createConnection(info.ipcEndpoint);
      sock.setEncoding("utf8");
      upstream = sock;
      let upBuf = "";
      sock.on("connect", () => {
        for (const msg of pendingUp) sock.write(msg + "\n");
        pendingUp.length = 0;
      });
      sock.on("data", (chunk: string) => {
        upBuf += chunk;
        let idx: number;
        while ((idx = upBuf.indexOf("\n")) >= 0) {
          const line = upBuf.slice(0, idx).trim();
          upBuf = upBuf.slice(idx + 1);
          if (!line) continue;
          void (async () => {
            if (closed) return;
            try {
              const frame = JSON.parse(line);
              if (frame.kind === "res" && inflight.has(frame.id)) {
                const req = inflight.get(frame.id)!;
                inflight.delete(frame.id);
                const allow = await hooks.after(req, frame, source);
                if (!allow) {
                  teardown();
                  return;
                }
              }
              if (!closed) sendDown(line);
            } catch {}
          })();
        }
      });
      sock.on("error", teardown);
      sock.on("close", teardown);
    };

    onDownMessage(text => {
      void (async () => {
        if (closed) return;
        let frame: any;
        try {
          frame = JSON.parse(text);
        } catch {
          teardown();
          return;
        }
        if (frame.kind === "req") {
          const allow = await hooks.before(frame as RpcReqFrame, source);
          if (!allow) {
            teardown();
            return;
          }
          inflight.set(frame.id, frame as RpcReqFrame);
        }
        ensureUpstream();
        if (!upstream || closed) return;
        if (upstream.connecting) pendingUp.push(text);
        else upstream.write(text + "\n");
      })();
    });
    onDownClose(teardown);
  }

  // Origin and Host of every accepted WebSocket upgrade, so suites can check what the desktop renderer sent (#49).
  const handshakes: WsHandshake[] = [];
  const wsSrv = await createLoopbackWsServer((peer: WsPeer, handshake: WsHandshake) => {
    handshakes.push(handshake);
    bridgeConnection(
      "ws",
      text => peer.sendText(text),
      () => peer.close(1011),
      cb => peer.onMessage(cb),
      cb => peer.onClose(cb),
    );
  });

  const ipcSrv = net.createServer(sock => {
    sock.setEncoding("utf8");
    let buf = "";
    let msgCb: ((t: string) => void) | null = null;
    let closeCb: (() => void) | null = null;
    sock.on("data", (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) msgCb?.(line);
      }
    });
    sock.on("close", () => closeCb?.());
    sock.on("error", () => closeCb?.());
    bridgeConnection(
      "ipc",
      text => {
        if (!sock.destroyed) sock.write(text + "\n");
      },
      () => sock.destroy(),
      cb => {
        msgCb = cb;
      },
      cb => {
        closeCb = cb;
      },
    );
  });
  ipcSrv.listen(ipcEndpoint);
  await once(ipcSrv, "listening");
  if (process.platform !== "win32") fs.chmodSync(ipcEndpoint, 0o600);

  return {
    hooks,
    handshakes,
    wsPort: wsSrv.port,
    wsUrl: wsSrv.url,
    ipcEndpoint,
    dropClients() {
      for (const fn of [...activeSockets]) fn();
    },
    async close() {
      for (const fn of [...activeSockets]) fn();
      await new Promise<void>(r => ipcSrv.close(() => r()));
      await new Promise<void>(r => wsSrv.server.close(() => r()));
    },
  };
}
