// On Windows cmd.exe, CreateProcess and Node look for a program in the current folder first, and an agent works in the folder
// of the project. A project from someone else can hold a `node.exe` or a `git.exe`: starting an agent must not run it.
import { before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import type { HarnessProfile } from "../packages/contracts/src/index.ts";
import { BUILTIN_HARNESS_PROFILES, discoverHarnessModels, probeHarnessProfile } from "../packages/harness/src/index.ts";
import { AcpTransport } from "../packages/harness/src/transports/acp.ts";
import { CodexAppServerTransport } from "../packages/harness/src/transports/codex.ts";
import { StreamJsonTransport } from "../packages/harness/src/transports/stream-json.ts";
import { spawnHarnessProcess, stopHarnessProcess } from "../packages/harness/src/transports/types.ts";

const VARIABLE = "NoDefaultCurrentDirectoryInExePath";
const windows = process.platform === "win32";
const onWindows = { skip: !windows };

// An agent that first runs a tool in the two ways of Node, as a CLI runs git. It speaks enough of each protocol.
const AGENT = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
if (process.platform === "win32") {
  spawnSync("adept-tool", ["direct"]);
  spawnSync("adept-tool shell", { shell: true });
}
const args = process.argv.slice(2);
const say = value => console.log(JSON.stringify(value));
if (args.includes("--version")) console.log("echo-agent 1.0.0");
else if (args.includes("--environment")) say(Object.entries(process.env).filter(([name]) => /^nodefaultcurrent/i.test(name)));
else if (args.includes("models")) console.log("vendor/m1");
else if (args.includes("--print")) say({ type: "result", result: "done" });
else
  createInterface({ input: process.stdin }).on("line", line => {
    const { id, method } = JSON.parse(line);
    if (id == null) return;
    const result =
      method === "session/new" ? { sessionId: "s", models: { availableModels: [{ modelId: "m1", name: "One" }] } }
      : method === "thread/start" ? { thread: { id: "s" } }
      : method === "model/list" ? { data: [{ id: "m1", displayName: "One" }] }
      : { protocolVersion: 1 };
    say({ jsonrpc: "2.0", id, result });
  });
`;

/** What `cmd-shim` of npm writes for a script: it runs the \`node\` that cmd.exe finds. */
const NPM =
  "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n" +
  '\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n' +
  "  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\n" +
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\agent.mjs" %*\r\n';
/** As Cursor installs itself: PowerShell between cmd.exe and the program. */
const POWERSHELL =
  '@echo off\r\nsetlocal enabledelayedexpansion\r\nset "SCRIPT_DIR=%~dp0"\r\n' +
  "%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -ExecutionPolicy Bypass " +
  '-File "%SCRIPT_DIR%agent.ps1" %*\r\n';

/** A program that only leaves a file beside itself, with what it was given. */
const PROGRAM = `using System.IO; using System.Reflection;
class Program { static void Main(string[] args) {
  File.AppendAllText(Assembly.GetExecutingAssembly().Location + ".ran", string.Join(" ", args) + "\\n"); } }`;
let program = "";

before(async () => {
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

/** An agent, the tool it runs, and a project with a program of the same name for everything that could be started. */
function setup(t: TestContext, shim: "npm" | "powershell" | "script") {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-current-"));
  const bin = path.join(base, "bin");
  const project = path.join(base, "project");
  for (const dir of [bin, project]) fs.mkdirSync(dir);
  const script = path.join(bin, "agent.mjs");
  fs.writeFileSync(script, AGENT, { mode: 0o755 });
  const cmd = path.join(bin, "agent.cmd");
  fs.writeFileSync(cmd, shim === "npm" ? NPM : POWERSHELL);
  // By its bare name, as a user could change it: PowerShell does not look in the current folder.
  fs.writeFileSync(path.join(bin, "agent.ps1"), '& node "$PSScriptRoot\\agent.mjs" $args\nexit $LASTEXITCODE\n');
  if (windows) {
    fs.copyFileSync(program, path.join(bin, "adept-tool.exe"));
    for (const name of ["node", "adept-tool", "cmd", "powershell", "taskkill", "title", "agent"])
      fs.copyFileSync(program, path.join(project, name + ".exe"));
  }
  // The version probe has no folder of its own: it runs in the one of the host, with the environment of the host.
  const { PATH } = process.env;
  const cwd = process.cwd();
  process.env.PATH = [bin, path.dirname(process.execPath), PATH].join(path.delimiter);
  process.chdir(project);
  t.after(() => {
    process.chdir(cwd);
    process.env.PATH = PATH;
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const ran = (dir: string) => fs.readdirSync(dir).filter(name => name.endsWith(".ran"));
  const tool = path.join(bin, "adept-tool.exe.ran");
  return {
    project,
    executable: shim === "script" ? script : cmd,
    env: { ...process.env },
    /** Checks one start: the agent ran the tool twice, and nothing in the project ran. */
    check: (what: string) => {
      assert.deepEqual(ran(project), [], what);
      assert.equal(fs.readFileSync(tool, "utf8"), "direct\nshell\n", what);
      fs.rmSync(tool);
    },
    ran: () => ran(project),
  };
}

const profileOf = (executable: string, id: string): HarnessProfile => ({
  ...BUILTIN_HARNESS_PROFILES.find(p => p.id === (id === "codex" ? "codex" : "qoder"))!,
  id,
  executable,
  nativeBinary: undefined,
  fallbackExecutable: undefined,
  searchSubdirs: [],
  arguments: [],
  envRefs: [],
});

for (const shim of ["npm", "powershell", "script"] as const) {
  test(`${shim}: no start of an agent runs a program from the project`, onWindows, async t => {
    const { project, executable, env, check } = setup(t, shim);

    for (const Transport of [AcpTransport, CodexAppServerTransport]) {
      const transport = new Transport(executable, [], env);
      try {
        const { remoteSessionId } = await transport.start(project, null, "supervised");
        assert.equal(remoteSessionId, "s", Transport.name);
      } finally {
        await transport.close();
      }
      check(Transport.name);
    }

    const print = new StreamJsonTransport(executable, ["--print"], env);
    await print.start(project, null, "supervised");
    const { text, error } = await print.runTurn({
      sessionId: "s",
      turnId: "t",
      prompt: "x",
      model: null,
      permissionMode: "supervised",
      onEvent: () => {},
      onWire: () => {},
      requestApproval: async () => "deny",
    });
    assert.equal(text, "done", error);
    check("StreamJsonTransport");

    for (const [id, model] of [
      ["codex", "m1"],
      ["acp:echo", "m1"],
      ["opencode", "vendor/m1"],
    ]) {
      const { models } = await discoverHarnessModels(profileOf(executable, id), { env, homeDir: project }, project);
      assert.deepEqual(
        models.map(m => m.id),
        ["", model],
        id,
      );
      check(`models of ${id}`);
    }

    assert.equal(probeHarnessProfile(profileOf(executable, "acp:echo"), { env }).cliVersion, "echo-agent 1.0.0");
    check("version");
  });
}

test("the variable is there once, whatever the user has set", async t => {
  const { project, executable, env } = setup(t, windows ? "npm" : "script");
  for (const own of [
    {},
    { [VARIABLE]: "0" },
    { [VARIABLE.toUpperCase()]: "" },
    { nodefaultcurrentdirectoryinexepath: "0" },
  ]) {
    const given = { ...env, ...own };
    const child = spawnHarnessProcess(executable, ["--environment"], project, given);
    child.stdin!.end();
    child.stderr!.resume();
    let out = "";
    child.stdout!.on("data", data => (out += data));
    await once(child, "close");
    // Elsewhere the variable means nothing, and the environment stays as it is.
    assert.deepEqual(JSON.parse(out), windows ? [[VARIABLE, "1"]] : Object.entries(own));
    assert.deepEqual(given, { ...env, ...own }, "the environment that was given is not changed");
  }
});

test("a taskkill.exe in the folder of the host is not taken for the one of Windows", onWindows, async t => {
  const { project, executable, env, ran } = setup(t, "script");
  // With the variable, so that only the end of the agent counts here.
  const child = spawnHarnessProcess(executable, [], project, { ...env, [VARIABLE]: "1" });
  child.stderr!.resume();
  child.stdin!.write('{"id":1}\n');
  await Promise.race([once(child.stdout!, "data"), once(child, "close")]);
  await stopHarnessProcess(child);
  assert.deepEqual(ran(), []);
});
