import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { resolveRuntime } from "../packages/execution/src/sandbox.ts";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { HostClient, readHostConnectionInfo } from "../apps/server/src/index.ts";

function cleanProfile(root: string): NodeJS.ProcessEnv {
  const python = resolveRuntime("python").exe;
  assert.ok(path.isAbsolute(python), "Provide an absolute ADEPT_PYTHON or a discoverable python");
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const paths =
    process.platform === "win32"
      ? [path.join(systemRoot, "System32"), systemRoot]
      : ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const env: NodeJS.ProcessEnv = {
    PATH: [path.dirname(process.execPath), path.dirname(python), ...paths].join(path.delimiter),
    HOME: root,
    USERPROFILE: root,
    ADEPT_PYTHON: python,
    PYTHONNOUSERSITE: "1",
    PYTHONUTF8: "1",
    LANG: "en_US.UTF-8",
  };
  for (const key of ["SystemRoot", "ComSpec", "WINDIR", "PATHEXT", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const key of ["APPDATA", "LOCALAPPDATA", "TMP", "TEMP", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) {
    const dir = path.join(root, key);
    fs.mkdirSync(dir, { recursive: true });
    env[key] = dir;
  }
  return env;
}

test("clean-room packaged host-daemon runs outside repo on Cyrillic+spaces path with OS sandbox, multi-file Python, notebook, and SymPy/Pint", async t => {
  const distDaemon = path.resolve("dist/host-daemon.mjs");
  if (!fs.existsSync(distDaemon)) {
    execFileSync(process.execPath, [path.resolve("scripts/build.mjs")], {
      stdio: "inherit",
      windowsHide: true,
    });
  }
  assert.ok(fs.existsSync(distDaemon), "dist/host-daemon.mjs must exist after build");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT чистая комната "));
  const hostDir = path.join(tmp, "host");
  const projectDir = path.join(tmp, "живой проект 1");
  fs.mkdirSync(hostDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  const control = path.join(tmp, "other-project", "control.txt");
  fs.mkdirSync(path.dirname(control));
  fs.writeFileSync(control, "outside");
  const listener = net.createServer(socket => socket.destroy());
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => {
    listener.close();
  });
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const positive = net.connect(address.port, "127.0.0.1");
  await once(positive, "connect");
  positive.destroy();
  assert.equal(fs.readFileSync(control, "utf8"), "outside");

  // Multi-file frozen Python script importing a sibling helper module from the frozen input dir.
  fs.writeFileSync(path.join(projectDir, "helper_mod.py"), "def compute_val(x):\n    return x * 6 + 7\n");
  fs.writeFileSync(
    path.join(projectDir, "main_calc.py"),
    `import helper_mod, socket
print('MULTI_FILE_OK=' + str(helper_mod.compute_val(6)))
try:
    with open(${JSON.stringify(control)}, 'rb') as handle:
        handle.read(1)
except (PermissionError, FileNotFoundError):
    print('DENIED_FILE')
else:
    raise RuntimeError('Read another project')
with socket.socket() as sock:
    sock.settimeout(2)
    try:
        sock.connect(('127.0.0.1', ${address.port}))
    except OSError:
        print('DENIED_NETWORK')
    else:
        raise RuntimeError('Reached host listener')
`,
  );

  // Start outside the repository with only the selected runtime and OS dependencies.
  const env = cleanProfile(path.join(tmp, "profile"));
  // macOS limits Unix socket paths to 103 bytes. Keep the working directory and HOME multilingual.
  const socketDir = process.platform === "darwin" ? fs.mkdtempSync("/tmp/adept-") : undefined;
  if (socketDir) env.TMPDIR = socketDir;
  const child = spawn(process.execPath, [distDaemon, hostDir], {
    cwd: tmp,
    env: { ...env, ADEPT_HOST_DIR: hostDir },
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });

  let startupError = "";
  child.stderr.on("data", chunk => {
    startupError = (startupError + chunk.toString()).slice(-2048);
  });
  t.after(async () => {
    try {
      const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
      try {
        await client.request("host.shutdown");
      } finally {
        client.close();
      }
    } catch {
      // The daemon may already have stopped. Kill a surviving child below.
    }
    await pause(150);
    if (child.exitCode === null) child.kill();
    if (socketDir) fs.rmSync(socketDir, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  });

  // Wait for host-daemon to publish connection info.
  let ready = false;
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    try {
      readHostConnectionInfo(hostDir);
      ready = true;
      break;
    } catch {
      await pause(50);
    }
  }
  assert.ok(ready, "Clean-room dist/host-daemon.mjs failed to start: " + startupError);

  const { client } = await HostClient.connect({ hostDir, transport: "ws", clientKind: "test" });
  t.after(() => client.close());

  const opened = await client.request("host.projects.open", { root: projectDir });

  // 1. Verify OS sandbox probe works from outside repo!
  const sandbox = await client.request("exec.sandbox.probe", { projectId: opened.projectId });
  t.diagnostic(
    JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      daemonSha256: createHash("sha256").update(fs.readFileSync(distDaemon)).digest("hex"),
      driver: sandbox.driver,
      controls: sandbox.enforcedControls,
    }),
  );
  assert.notEqual(sandbox.driver, "none", "Clean-room acceptance requires OS isolation");

  // 2. Run multi-file Python script in sandbox (verifying PYTHONPATH=/work/in and non--I execution).
  await client.request("exec.run.start", {
    projectId: opened.projectId,
    spec: {
      requestId: "clean-room-req-1",
      attemptId: "clean-room-py-1",
      runtime: "python",
      entrypointPath: "main_calc.py",
      inputPaths: ["helper_mod.py"],
      grant: {
        requireOsSandbox: true,
        network: "deny",
        requiredControls: ["fs-ro-inputs", "fs-staging-only", "net-deny"],
      },
    },
  });
  let status;
  for (let i = 0; i < 120; i++) {
    status = await client.request("exec.run.status", {
      projectId: opened.projectId,
      attemptId: "clean-room-py-1",
    });
    if (status?.terminal) break;
    await pause(100);
  }
  assert.equal(status?.terminal?.outcome, "completed", `Clean-room sandbox run failed: ${JSON.stringify(status)}`);
  const logs = await client.request("exec.run.logs", {
    projectId: opened.projectId,
    attemptId: "clean-room-py-1",
  });
  assert.match(logs.text, /MULTI_FILE_OK=43/);
  assert.match(logs.text, /DENIED_FILE/);
  assert.match(logs.text, /DENIED_NETWORK/);

  // 3. Verify project.notebook resolves relative to dist/app root without ENOENT!
  const notebook = await client.request("project.notebook");
  assert.ok(Array.isArray(notebook) && notebook.length > 0, "project.notebook must load in clean-room");

  // 4. Verify SymPy CAS + Pint SI work from clean-room daemon.
  const cas = await client.request("science.cas.verify", { mode: "oscillator", massKg: 1, stiffnessNm: 9 });
  assert.equal(cas.passed, true);
  const units = await client.request("science.units.check", { massKg: 1, stiffnessNm: 9, trajectoryUnit: "meter" });
  assert.equal(units.passed, true);

  // 5. Verify bundled dist/node_modules/node-pty works from clean-room os.tmpdir()!
  const term = await client.request("terminal.open", { projectId: opened.projectId, cols: 80, rows: 24 });
  assert.equal(term.backend, "node-pty");
  const tsub = await client.request("terminal.subscribe", { projectId: opened.projectId, terminalId: term.terminalId });
  let termOut = String(tsub.buffer ?? "");
  client.onStream(tsub.streamId, ev => {
    if (ev.payload && typeof ev.payload === "object" && "data" in ev.payload) termOut += String(ev.payload.data ?? "");
  });
  await client.request("terminal.input", {
    projectId: opened.projectId,
    terminalId: term.terminalId,
    data: "echo CLEAN_ROOM_PTY_OK\r",
  });
  for (let i = 0; i < 120 && !termOut.includes("CLEAN_ROOM_PTY_OK"); i++) {
    await pause(50);
  }
  assert.match(termOut, /CLEAN_ROOM_PTY_OK/);
  await client.request("terminal.close", { projectId: opened.projectId, terminalId: term.terminalId });
});
