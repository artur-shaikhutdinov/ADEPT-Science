// An agent that is asked for its version or its models starts in an empty folder, wherever the host was started: there it
// finds no settings of a project. The folder goes when the agent has answered, failed or taken too long.
import { before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import type { HarnessProfile } from "../packages/contracts/src/index.ts";
import { isProcessAlive } from "../packages/execution/src/index.ts";
import { BUILTIN_HARNESS_PROFILES, discoverHarnessModels, probeHarnessProfile } from "../packages/harness/src/index.ts";

type Mode = "answers" | "fails" | "silent";
const does = { answers: "answers", fails: "fails", silent: "says nothing" };
/** What the agent has seen where it started. */
type Seen = { pid: number; cwd: string; files: string[]; folders: string[]; session?: string };

// It leaves a file where it works. In the mode `fails` it quits at once, in the mode `silent` it says nothing.
const AGENT = `
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
const home = path.dirname(process.argv[1]);
const mode = fs.readFileSync(path.join(home, "mode"), "utf8");
const seen = {
  pid: process.pid,
  cwd: process.cwd(),
  files: fs.readdirSync("."),
  folders: ["PWD", "OLDPWD", "INIT_CWD"].map(name => process.env[name]).filter(Boolean),
};
const save = () => fs.writeFileSync(path.join(home, "seen.json"), JSON.stringify(seen));
save();
fs.writeFileSync("left.txt", "x", { mode: 0o444 });
if (mode === "fails") process.exit(1);
if (mode === "silent") setInterval(() => {}, 1000);
else if (process.argv.includes("--version")) console.log("probed 1.0.0");
else if (process.argv.includes("models")) console.log("vendor/m1");
else createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id == null) return;
  if (method === "session/new") { seen.session = params.cwd; save(); }
  const result =
    method === "session/new" ? { models: { availableModels: [{ modelId: "m1", name: "One" }] } }
    : method === "model/list" ? { data: [{ id: "m1", displayName: "One" }] }
    : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`;

/** The folder in which this process, as a host, was started. */
let start = "";
before(() => {
  const back = process.cwd();
  start = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "adept-start-folder-")));
  fs.writeFileSync(path.join(start, "AGENTS.md"), "Settings of someone else");
  process.chdir(start);
  // As a shell and npm leave them.
  for (const name of ["PWD", "OLDPWD", "INIT_CWD"]) process.env[name] = start;
  process.on("exit", () => {
    process.chdir(back);
    fs.rmSync(start, { recursive: true, force: true });
  });
});

function setUp(t: TestContext, id: string, mode: Mode) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "adept-asked-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 }));
  fs.writeFileSync(path.join(dir, "mode"), mode);
  const script = path.join(dir, "agent.mjs");
  fs.writeFileSync(script, AGENT, { mode: 0o755 });
  let executable = script;
  if (process.platform === "win32") {
    // As npm installs a CLI: the agent is the child of a cmd.exe.
    executable = path.join(dir, "agent.cmd");
    fs.writeFileSync(executable, `@"${process.execPath}" "${script}" %*\r\n`);
  }
  const profile: HarnessProfile = {
    ...BUILTIN_HARNESS_PROFILES.find(p => p.id === (id === "opencode" ? id : "codex"))!,
    ...(id === "acp:asked" ? { id, transport: "acp" as const } : {}),
    executable,
    nativeBinary: undefined,
    fallbackExecutable: undefined,
    searchSubdirs: [],
    arguments: [],
    envRefs: [],
  };
  /** Checks what the agent saw and that nothing is left of it. */
  const check = () => {
    const seen: Seen = JSON.parse(fs.readFileSync(path.join(dir, "seen.json"), "utf8"));
    t.after(() => {
      if (isProcessAlive(seen.pid)) process.kill(seen.pid, "SIGKILL");
    });
    assert.notEqual(seen.cwd, start);
    assert.match(path.basename(seen.cwd), /^adept-agent-probe-/);
    assert.deepEqual(seen.files, []);
    assert.deepEqual(seen.folders, []);
    if (seen.session) assert.equal(seen.session, seen.cwd);
    return seen;
  };
  return { dir, profile, check };
}

for (const id of ["acp:asked", "codex", "opencode"])
  for (const mode of ["answers", "fails", "silent"] as const)
    test(`${id}: an agent that ${does[mode]} is asked for its models in an empty folder`, async t => {
      const { dir, profile, check } = setUp(t, id, mode);
      const { models } = await discoverHarnessModels(profile, { env: process.env, homeDir: dir }, null, {
        timeoutMs: 3000,
      });
      const seen = check();
      assert.equal(fs.existsSync(seen.cwd), false);
      assert.equal(models.length, mode === "answers" ? 2 : 1);
      if (id === "acp:asked" && mode === "answers") assert.equal(seen.session, seen.cwd);
    });

for (const mode of ["answers", "fails", "silent"] as const)
  test(`an agent that ${does[mode]} is asked for its version in an empty folder`, async t => {
    const { dir, profile, check } = setUp(t, "codex", mode);
    const { cliVersion } = probeHarnessProfile(profile, { env: process.env, homeDir: dir });
    const seen = check();
    if (mode === "silent") {
      // Windows ends only its cmd.exe in time, so the agent and the folder go a moment later.
      for (let i = 0; i < 400 && (fs.existsSync(seen.cwd) || isProcessAlive(seen.pid)); i++) await pause(50);
      assert.equal(isProcessAlive(seen.pid), false);
    }
    assert.equal(fs.existsSync(seen.cwd), false);
    assert.equal(cliVersion, mode === "answers" ? "probed 1.0.0" : null);
  });
