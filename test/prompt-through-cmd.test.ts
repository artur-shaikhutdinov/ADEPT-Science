// The prompt, the model name and the arguments of an agent reach it as they are, or it does not start. On Windows a CLI
// that npm installs is a .cmd file, so cmd.exe reads the command line first: it must find no command of its own there.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { ServiceError, type HarnessProfile } from "../packages/contracts/src/index.ts";
import { BUILTIN_HARNESS_PROFILES, discoverHarnessModels, probeHarnessProfile } from "../packages/harness/src/index.ts";
import { AcpTransport } from "../packages/harness/src/transports/acp.ts";
import { batchFileCommand } from "../packages/harness/src/transports/batch-file.ts";
import { StreamJsonTransport } from "../packages/harness/src/transports/stream-json.ts";
import { spawnHarnessProcess } from "../packages/harness/src/transports/types.ts";
import { startError, TURN_ERROR_HINTS } from "../apps/web/src/lib/startError.ts";
import { ClientRpcError } from "../apps/web/src/transport/client.ts";

type TestContext = { after: (fn: () => unknown) => void };
const windows = process.platform === "win32";
const onWindows = { skip: !windows };

/** Says what it got, byte for byte. It ends without reading its input if it is asked to. */
const AGENT = `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("echo-agent 1.0.0"); process.exit(0); }
const chunks = [];
if (!process.argv.includes("--deaf")) for await (const chunk of process.stdin) chunks.push(chunk);
const text = JSON.stringify({ argv: process.argv.slice(2), stdin: Buffer.concat(chunks).toString("base64") });
console.log(JSON.stringify({ type: "result", result: text }));
`;

/** What `cmd-shim` of npm writes for a script with \`#!/usr/bin/env node\`, and for a program (as Claude Code is one now). */
const HEAD =
  "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n";
const NPM_SCRIPT =
  HEAD +
  '\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n' +
  "  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\n" +
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\pkg\\agent.mjs" %*\r\n';
const NPM_PROGRAM = HEAD + `"${process.execPath}"   %*\r\n`;
/** As Cursor installs itself: delayed expansion, and PowerShell between cmd.exe and Node. */
const POWERSHELL =
  '@echo off\r\nsetlocal enabledelayedexpansion\r\nset "SCRIPT_DIR=%~dp0"\r\n' +
  "%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -ExecutionPolicy Bypass " +
  '-File "%SCRIPT_DIR%agent.ps1" %*\r\n';

const KEY = "sk-not-for-the-agent";
const env = {
  ...process.env,
  ADEPT_TEST_KEY: KEY,
  PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
};

/** An agent in a folder with this name, and an empty folder where it works. */
function install(t: TestContext, folder = "with space (x86), 100% yes! ЖЗИ", shim = NPM_SCRIPT) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-cmd-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 }));
  const bin = path.join(base, folder);
  const cwd = path.join(base, "project");
  for (const dir of [path.join(bin, "pkg"), cwd]) fs.mkdirSync(dir, { recursive: true });
  const script = path.join(bin, "pkg", "agent.mjs");
  fs.writeFileSync(script, AGENT, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "agent.cmd"), shim);
  fs.writeFileSync(
    path.join(bin, "agent.ps1"),
    `& "${process.execPath}" "$PSScriptRoot\\pkg\\agent.mjs" $args\nexit $LASTEXITCODE\n`,
  );
  return { base, bin, cwd, script, cmd: path.join(bin, "agent.cmd") };
}

async function ask(executable: string, cwd: string, prompt: string, args: string[] = [], model: string | null = null) {
  const transport = new StreamJsonTransport(executable, ["--print", ...args], env);
  await transport.start(cwd, model, "supervised");
  const { outcome, text, error } = await transport.runTurn({
    sessionId: "s",
    turnId: "t",
    prompt,
    model,
    permissionMode: "supervised",
    onEvent: () => {},
    onWire: () => {},
    requestApproval: async () => "deny",
  });
  assert.equal(outcome, "completed", error);
  const got = JSON.parse(text) as { argv: string[]; stdin: string };
  return { argv: got.argv, prompt: Buffer.from(got.stdin, "base64") };
}

const PROMPTS: Record<string, string> = {
  "a quote and &": 'say "hi" & echo x> ran.txt & rem "',
  "& without spaces": "a&echo.x>ran.txt",
  "| < > ( )": "(a | b) < c > ran.txt",
  "^ and quotes": 'a^b "c^d" ^& echo x> ran.txt',
  "%NAME%": "PATH is %PATH%, the key %ADEPT_TEST_KEY% and 100%",
  "!NAME!": "the key is !ADEPT_TEST_KEY!",
  "line breaks": "first line\nsecond\r\n\r\necho x> ran.txt\n",
  Cyrillic: "Выведи закон Гука: F = −kx, «ω² = k/m» 🙂",
  backslashes: 'C:\\dir\\ "C:\\dir\\" \\\\" \\',
  "an option": "--version",
  "longer than a command line": 'Строка & %PATH% "x"\n'.repeat(20_000),
};

test("a prompt reaches the agent byte for byte, and nothing else runs", async t => {
  const { cwd, script, cmd } = install(t);
  for (const [name, prompt] of Object.entries(PROMPTS)) {
    const got = await ask(windows ? cmd : script, cwd, prompt, [], "some/model-1");
    assert.ok(got.prompt.equals(Buffer.from(prompt, "utf8")), name);
    assert.deepEqual(got.argv, ["--print", "--model", "some/model-1"], name);
    assert.deepEqual(fs.readdirSync(cwd), [], name);
  }
});

test("a prompt also passes a batch file with delayed expansion and PowerShell", onWindows, async t => {
  const { cwd, cmd } = install(t, "cursor agent", POWERSHELL);
  const prompt = Object.values(PROMPTS).join("\n");
  const got = await ask(cmd, cwd, prompt, [], "claude-opus-4-8[context=1m,effort=high,fast=false]");
  assert.ok(got.prompt.equals(Buffer.from(prompt, "utf8")));
  assert.deepEqual(got.argv, ["--print", "--model", "claude-opus-4-8[context=1m,effort=high,fast=false]"]);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test("an agent that ends before it has read the prompt does not stop the host", async t => {
  const { cwd, script, cmd } = install(t);
  const got = await ask(windows ? cmd : script, cwd, "x".repeat(5_000_000), ["--deaf"]);
  assert.equal(got.prompt.length, 0);
});

const ARGUMENTS = [
  "",
  "plain",
  "with space",
  'model_provider="local"',
  '{"a": ["b c", "d&e"], "f": "\\"g\\""}',
  '" & echo x> ran.txt & rem "',
  '"&echo.x>ran.txt&"',
  "a&echo.x>ran.txt",
  "a|b<c>d (e) , ; = [f] @ # $ ~ ' `",
  "https://host/?a=1&b=2",
  "C:\\dir with space\\",
  '\\\\server\\share\\ \\" \\\\',
  "Жёлудь — 🙂",
  "--",
];

/** What the agent got as arguments, or null if it did not start. */
async function argumentsOf(executable: string, cwd: string, args: string[]): Promise<string[] | null> {
  const child = spawnHarnessProcess(executable, args, cwd, env);
  child.stdin!.end();
  child.stderr!.resume();
  let out = "";
  child.stdout!.on("data", data => (out += data));
  const [code] = await once(child, "close");
  return code === 0 ? JSON.parse(JSON.parse(out).result).argv : null;
}

test("an argument reaches an agent behind a batch file as it is", onWindows, async t => {
  const { base, cwd, cmd, script } = install(t);
  assert.deepEqual(await argumentsOf(cmd, cwd, ARGUMENTS), ARGUMENTS);
  for (const arg of ARGUMENTS) assert.deepEqual(await argumentsOf(cmd, cwd, [arg]), [arg]);
  // Here the program is Node, so its script is the first argument.
  const program = install(t, "program", NPM_PROGRAM);
  const plain = path.join(base, "agent.mjs");
  fs.copyFileSync(script, plain);
  assert.deepEqual(await argumentsOf(program.cmd, cwd, [plain, ...ARGUMENTS]), ARGUMENTS);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

const refusal = (reason: string, character?: string) => (error: unknown) => {
  assert.ok(error instanceof ServiceError);
  assert.equal(error.failure.code, "HARNESS_UNAVAILABLE");
  const { unsafeStart } = error.failure.details as { unsafeStart: Record<string, string> };
  assert.deepEqual([unsafeStart.reason, unsafeStart.character], [reason, character]);
  assert.ok(!error.message.includes("secret"), "an argument can hold a key");
  return true;
};

test("an argument that a batch file could change is refused before anything starts", onWindows, async t => {
  const { cwd, cmd, script } = install(t);
  for (const [arg, character] of [
    ["secret %ADEPT_TEST_KEY%", "%"],
    ["secret 100%", "%"],
    ["secret !ADEPT_TEST_KEY!", "!"],
    ["secret ^", "^"],
    ["secret\necho x> ran.txt", "\\x0a"],
    ["secret\recho x> ran.txt", "\\x0d"],
    ["secret\0", "\\x00"],
  ]) {
    assert.throws(() => spawnHarnessProcess(cmd, [arg], cwd, env), refusal("argument", character));
    // The session does not start, so no turn is recorded. The same holds for a model name.
    const model = new StreamJsonTransport(cmd, ["--print"], env);
    await assert.rejects(model.start(cwd, arg, "supervised"), refusal("argument", character));
    await assert.rejects(
      new AcpTransport(cmd, [arg], env).start(cwd, null, "supervised"),
      refusal("argument", character),
    );
  }
  // Only a batch file is concerned.
  const args = ["%ADEPT_TEST_KEY%", "a^b!", "two\nlines"];
  assert.deepEqual(await argumentsOf(script, cwd, args), args);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test("arguments near the limit of cmd.exe arrive whole or not at all", onWindows, async t => {
  const { cwd, cmd } = install(t);
  let whole = 0;
  for (let length = 7600; length <= 8200; length += 60) {
    const args = ["x".repeat(length / 2), "y".repeat(length / 2)];
    let got: string[] | null = null;
    try {
      got = await argumentsOf(cmd, cwd, args);
    } catch (error) {
      refusal("length")(error);
    }
    if (got) whole++;
    if (got) assert.deepEqual(got, args);
  }
  assert.ok(whole > 0);
  assert.throws(() => spawnHarnessProcess(cmd, ["x".repeat(8200)], cwd, env), refusal("length"));
});

test("the limit is the one of cmd.exe, whose path and options count too", onWindows, t => {
  for (const folder of ["short", "l".repeat(120)]) {
    // It does not pass its arguments on, so only the first line counts.
    const { cwd, cmd } = install(t, folder, "@echo it runs\r\n");
    const start = (length: number) => batchFileCommand(cmd, ["x".repeat(length)]);
    let length = 8191;
    const tooLong = () => {
      try {
        return !start(length);
      } catch (error) {
        return refusal("length")(error);
      }
    };
    while (tooLong()) length--;
    const { command, args } = start(length);
    assert.equal([command, ...args].join(" ").length, 8191);
    const runs = (line: string[]) =>
      spawnSync(command, line, { cwd, env, encoding: "utf8", windowsHide: true, windowsVerbatimArguments: true })
        .stdout;
    assert.match(runs(args), /it runs/);
    assert.doesNotMatch(runs([...args.slice(0, -1), args.at(-1)!.replace("xxx", "xxxx")]), /it runs/);
  }
});

test("a path with a quote or a control character is refused, and the message shows it", onWindows, async t => {
  const { cwd } = install(t);
  for (const [name, character, readable] of [
    ['a"b', '"', 'a"b'],
    ["a\nb", "\\x0a", "a\\x0ab"],
    ["a\0b", "\\x00", "a\\x00b"],
    ["a\x1fb", "\\x1f", "a\\x1fb"],
  ]) {
    assert.throws(
      () => spawnHarnessProcess(`C:\\${name}\\agent.cmd`, [], cwd, env),
      (error: unknown) => {
        refusal("path", character)(error);
        const { message, failure } = error as ServiceError;
        const file = `C:\\${readable}\\agent.cmd`;
        assert.ok(message.includes(`its path contains ${character}. "${file}" is a batch file`), message);
        assert.equal((failure.details as { unsafeStart: { executable: string } }).unsafeStart.executable, file);
        return true;
      },
    );
  }
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test("a batch file in a folder that npm's batch files cannot name is refused", onWindows, async t => {
  for (const [folder, character] of [
    ["R&D", "&"],
    ["R & D", "&"],
    ["a^b", "^"],
  ]) {
    const { cwd, cmd } = install(t, folder);
    assert.throws(() => spawnHarnessProcess(cmd, [], cwd, env), refusal("path", character));
    const profile: HarnessProfile = {
      ...BUILTIN_HARNESS_PROFILES.find(p => p.id === "qoder")!,
      id: "acp:echo",
      executable: cmd,
      arguments: [],
      envRefs: [],
    };
    // The list of agents and models goes on without it.
    const probe = probeHarnessProfile(profile, { env, homeDir: cwd });
    assert.deepEqual([probe.cliStatus, probe.cliVersion], ["broken", null]);
    const models = await discoverHarnessModels(profile, { env, homeDir: cwd });
    assert.equal(models.status, "default_only");
    assert.match(models.message!, /was not started/);
    assert.deepEqual(fs.readdirSync(cwd), []);
  }
  for (const folder of ["%ADEPT_TEST_KEY% x", "!ADEPT_TEST_KEY!", "a;b=c,d"]) {
    const { cwd, cmd } = install(t, folder);
    assert.deepEqual(await argumentsOf(cmd, cwd, ["x"]), ["x"], folder);
    const version = probeHarnessProfile(
      { ...BUILTIN_HARNESS_PROFILES.find(p => p.id === "qoder")!, executable: cmd },
      { env, homeDir: cwd },
    ).cliVersion;
    assert.equal(version, "echo-agent 1.0.0", folder);
  }
});

test("a cmd.exe in the folder of the project is not taken for the one of Windows", onWindows, async t => {
  const { cwd, cmd } = install(t);
  fs.copyFileSync(path.join(process.env.SystemRoot!, "System32", "whoami.exe"), path.join(cwd, "cmd.exe"));
  // Set by some programs that start ADEPT; then Windows does not look there anyway.
  const { NoDefaultCurrentDirectoryInExePath: before } = process.env;
  delete process.env.NoDefaultCurrentDirectoryInExePath;
  t.after(() => {
    if (before !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = before;
  });
  assert.deepEqual(await argumentsOf(cmd, cwd, ["x"]), ["x"]);
});

test("the window says in its language why an agent was not started", () => {
  const catalog = (locale: string) =>
    JSON.parse(fs.readFileSync(path.resolve(`apps/web/src/i18n/${locale}.json`), "utf8")) as Record<string, string>;
  const error = (details?: unknown) =>
    new ClientRpcError({ version: 1, code: "HARNESS_UNAVAILABLE", message: "as the host says", details });
  for (const locale of ["en", "ru"]) {
    const texts = catalog(locale);
    const t = (key: string, params?: Record<string, string | number>) =>
      (texts[key] ?? assert.fail(key)).replace(/\{(\w+)\}/g, (_, name) => String(params![name]));
    const shown = ["argument", "path", "length"].map(reason =>
      startError(t, error({ unsafeStart: { reason, character: "%", executable: "C:\\agent.cmd" } })),
    );
    assert.equal(new Set(shown).size, 3);
    for (const text of shown) assert.match(text, /C:\\agent\.cmd/);
    for (const text of shown.slice(0, 2)) assert.match(text, / %/);
    // An agent that is switched off, as the start of a session and as the result of a turn.
    const off = startError(t, error({ profileId: "codex", disabled: true }));
    assert.match(
      off,
      locale === "en" ? /switched off.*Settings → Harnesses & Models/ : /Отключённый.*Харнесы и модели/,
    );
    assert.equal(t(TURN_ERROR_HINTS.get("HARNESS_UNAVAILABLE")!), off);
    assert.equal(new Set([...TURN_ERROR_HINTS.values()].map(key => t(key))).size, TURN_ERROR_HINTS.size);
    for (const other of [error(), error(null), error({ disabled: false }), error({ cliPath: "x" })]) {
      const code = "HARNESS_UNAVAILABLE";
      assert.equal(startError(t, other), `${t("hostError." + code)} (${code} · as the host says)`);
    }
    assert.equal(startError(t, new Error("as the host says")), "as the host says");
  }
});
