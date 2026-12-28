// The daemon keeps the current folder of the program that started it, for example that of a terminal in a project from
// someone else. Windows looks for a program there before PATH, so the daemon must not take its git, python, where, taskkill
// or cmd from it. The terminals of the user and the scripts keep the behaviour that Windows has without ADEPT.
import { before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { HostClient } from "../apps/server/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";
import type { Client } from "./data-fixture.ts";
import { probeSandbox } from "../packages/execution/src/index.ts";

const VARIABLE = "NoDefaultCurrentDirectoryInExePath";
const DAEMON = fileURLToPath(new URL("../apps/server/src/daemon.ts", import.meta.url));
const windows = process.platform === "win32";

/** A program that only leaves a file beside itself. */
const PROGRAM = `using System.IO; using System.Reflection;
class Program { static void Main(string[] args) {
  File.AppendAllText(Assembly.GetExecutingAssembly().Location + ".ran", string.Join(" ", args) + "\\n"); } }`;
let program = "";

before(() => {
  // Some programs that start the tests set it, and then nothing here would show.
  for (const name of Object.keys(process.env)) if (/^nodefaultcurrent/i.test(name)) delete process.env[name];
  if (!windows) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-planted-"));
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  program = path.join(dir, "program.exe");
  const source = path.join(dir, "program.cs");
  fs.writeFileSync(source, PROGRAM);
  const csc = path.join(process.env.SystemRoot!, "Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe");
  const built = spawnSync(csc, ["/nologo", `/out:${program}`, source], { encoding: "utf8", windowsHide: true });
  assert.equal(built.status, 0, built.stdout);
});

async function until<T>(what: string, look: () => Promise<T | false | undefined> | T | false | undefined): Promise<T> {
  for (let i = 0; i < 1200; i++) {
    const found = await look();
    if (found) return found;
    await pause(50);
  }
  assert.fail("Timed out: " + what);
}

/** The daemon as a process of its own, started in a folder with a program for every name that the host uses. */
async function daemonIn(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adept-host-folder-")));
  const folder = path.join(base, "foreign");
  const root = path.join(base, "proj");
  for (const dir of [folder, root]) fs.mkdirSync(dir);
  if (windows)
    for (const name of ["git", "python", "python3", "where", "taskkill", "cmd", "powershell", "node"])
      fs.copyFileSync(program, path.join(folder, name + ".exe"));
  const hostDir = path.join(base, "host");
  const daemon = spawn(process.execPath, [DAEMON, hostDir], {
    cwd: folder,
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, ...env },
  });
  const exited = once(daemon, "exit");
  t.after(async () => {
    daemon.kill("SIGKILL");
    await exited;
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
  });
  const { client } = await until("the daemon answers", () =>
    HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" }).catch(() => undefined),
  );
  t.after(() => client.close());
  const { projectId } = await client.request("host.projects.open", { root });
  const call: Client["call"] = (method, params = {}): Promise<RpcResult> =>
    client.requestByName(method, params as Record<string, unknown>, { projectId });
  const ran = () => fs.readdirSync(folder).filter(name => name.endsWith(".ran"));
  /** What a new terminal of the user prints for `command`, up to the line END. */
  const terminal = async (command: string) => {
    const { terminalId } = await call("terminal.open");
    await call("terminal.input", { terminalId, data: `${command} & echo EN^D\r` });
    const screen = await until("the terminal answers", async () => {
      const { buffer, streamId } = await call("terminal.subscribe", { terminalId });
      await call("terminal.unsubscribe", { streamId });
      // The command itself is on the screen too, but with its `^`.
      return String(buffer).includes("END") && String(buffer);
    });
    assert.deepEqual(await call("terminal.close", { terminalId }), { closed: true });
    return screen;
  };
  return { root, call, ran, terminal };
}

test("the host takes no program from the folder in which it was started", { skip: !windows }, async t => {
  const { root, call, ran, terminal } = await daemonIn(t);

  spawnSync("git", ["init", root], { windowsHide: true });
  const { isGitRepo } = await call("workspace.git.status");
  assert.deepEqual(ran(), [], "git");
  assert.equal(isGitRepo, true);

  await call("science.env");
  assert.deepEqual(ran(), [], "the scientific worker");

  const { id } = await call("jobs.load", { count: 100_000, delay: 100 });
  await call("jobs.cancel", { jobId: id });
  assert.deepEqual(ran(), [], "taskkill for a log job");

  await terminal("echo open");
  assert.deepEqual(ran(), [], "taskkill for a terminal");

  if (probeSandbox().driver === "none") return;
  fs.writeFileSync(
    path.join(root, "names.py"),
    `import os\nprint([k for k in os.environ if k.lower().startswith("nodef")])\n`,
  );
  const spec = { attemptId: "r", requestId: "r/start", entrypointPath: "names.py", runtime: "python", grant: {} };
  await call("exec.run.start", { spec });
  const text = await until("the script ends", async () => {
    const { lifecycle } = await call("exec.run.status", { attemptId: "r" });
    return (
      lifecycle !== "running" && lifecycle !== "requested" && (await call("exec.run.logs", { attemptId: "r" })).text
    );
  });
  assert.deepEqual(ran(), [], "where and python for a script");
  assert.match(text, /^\[\]/, "a script does not get the variable");
});

test("a terminal of the user finds programs as Windows does without ADEPT", { skip: !windows }, async t => {
  const own = `set ${VARIABLE}`;
  const { root, terminal } = await daemonIn(t);
  assert.doesNotMatch(await terminal(own), new RegExp(`${VARIABLE}=`, "i"));
  fs.copyFileSync(program, path.join(root, "adept-tool.exe"));
  await terminal("adept-tool");
  assert.ok(fs.existsSync(path.join(root, "adept-tool.exe.ran")), "a program in the project runs by its name");
});

test("a terminal keeps the variable that the user has set, as it is", { skip: !windows }, async t => {
  const { terminal } = await daemonIn(t, { [VARIABLE.toUpperCase()]: "0" });
  assert.match(await terminal(`set ${VARIABLE}`), new RegExp(`${VARIABLE.toUpperCase()}=0`));
});
