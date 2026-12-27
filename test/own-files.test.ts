// ADEPT finds its helpers, scripts and pages beside the running module and never in the current folder: that can be the
// folder of a project from someone else, and the two Windows helpers get the keys of the user and start the scripts.
// Every test starts a process in a folder that holds a file for each of these names.
import { before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { HostClient, readHostConnectionInfo } from "../apps/server/src/index.ts";
import { digest } from "../packages/contracts/src/index.ts";

const repo = path.resolve(import.meta.dirname, "..");
const windows = process.platform === "win32";

/** A program that only leaves a file beside itself. */
const PROGRAM = `using System.IO; using System.Reflection;
class Program { static void Main(string[] args) {
  File.AppendAllText(Assembly.GetExecutingAssembly().Location + ".ran", string.Join(" ", args) + "\\n"); } }`;
let program = "";

before(() => {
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

const KEYCHAIN_EXE = "dist/adept-win-keychain.exe";
const SANDBOX_EXE = "dist/adept-win-sandbox.exe";
const SANDBOX_RUST = "packages/execution/native/win-sandbox/target/release/adept-win-sandbox.exe";
const SOURCES = [
  "packages/harness/native/win-keychain-cs/AdeptWinKeychain.cs",
  "packages/execution/native/win-sandbox-cs/AdeptWinSandbox.cs",
];
const WORKER = "packages/science/python/science_worker.py";
const KIMI = ".tools/node_modules/@moonshot-ai/kimi-code/dist/main.mjs";
const AGENTS = ["dist/mock-acp-agent.mjs", "dist/mock-codex-agent.mjs"];

function put(root: string, name: string, content: string) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (name.endsWith(".exe")) fs.copyFileSync(program, file);
  else fs.writeFileSync(file, content);
}

/** Puts a file for each name into `root`. Without the programs, the C# sources come into play. */
function plant(root: string, { programs = true } = {}) {
  if (windows) {
    if (programs) for (const name of [KEYCHAIN_EXE, SANDBOX_EXE, SANDBOX_RUST]) put(root, name, "");
    for (const name of SOURCES) put(root, name, PROGRAM);
  }
  for (const name of [WORKER, "packages/science/python/table_worker.py", KIMI, ...AGENTS, "dist/science-mcp.mjs"])
    put(root, name, "planted");
  put(root, "dist/web/index.html", "planted");
  put(root, "fixtures/notebook.json", "[]");
}

/** Puts programs where an older ADEPT kept the helpers that it had compiled, under the names that it would start. */
function plantInTemp(temp: string) {
  if (!windows) return;
  for (const [i, name] of ["adept-win-keychain", "adept-win-sandbox"].entries()) {
    const source = digest(fs.readFileSync(path.join(repo, SOURCES[i]))).slice(0, 16);
    put(temp, `${name}-cache/${name}-${source}.exe`, "");
  }
}

/** What the process finds, as JSON. `at` gives the way to import a source file. */
const report = (at: (file: string) => string) => `
import { OsKeychainStore, resolveExecutable } from ${at("packages/harness/src/index.ts")};
import { probeWindowsSandbox } from ${at("packages/execution/src/sandbox-win.ts")};
import { resolveScienceWorkerPath } from ${at("packages/science/src/index.ts")};
import { resolveMockAgentScript } from ${at("packages/harness-conformance/src/suite.ts")};
const found = look => { try { return look(); } catch { return null; } };
const windows = process.platform === "win32";
console.log(JSON.stringify({
  keychain: windows && new OsKeychainStore(process.argv.at(-1)).probe().available,
  sandbox: windows && probeWindowsSandbox().helper,
  why: windows
    ? [new OsKeychainStore(process.argv.at(-1)).probe().reason, probeWindowsSandbox().report.degradedControls[0]?.reason]
    : [],
  worker: found(resolveScienceWorkerPath),
  agents: ["acp", "codex"].map(kind => found(() => resolveMockAgentScript(kind))),
  kimi: resolveExecutable("kimi", [], { env: {}, homeDir: process.argv.at(-1) }),
}));`;

/**
 * A folder of its own: `start` is where the process starts, and `app` where the bundle lies. The folder around them holds
 * planted files too, as a bundle once looked three folders up, which is right for the sources only.
 */
function setUp(t: TestContext, planted = {}) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "adept-own-files-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 }));
  const start = path.join(base, "start");
  const app = path.join(base, "apps", "adept");
  const temp = path.join(base, "temp");
  const hostDir = path.join(base, "host");
  for (const dir of [start, temp, path.join(app, "dist")]) fs.mkdirSync(dir, { recursive: true });
  plant(base, planted);
  plant(start, planted);
  plantInTemp(temp);
  // The sandbox needs no Python here: without one its probe ends at once.
  const env: NodeJS.ProcessEnv = { ...process.env, ADEPT_PYTHON: "adept-no-python", ADEPT_HOST_DIR: hostDir };
  // Only Windows has helpers, and elsewhere the host has its socket in the temp folder: on macOS the path of a socket may
  // have 103 characters, too few for a folder in here.
  if (windows) Object.assign(env, { TEMP: temp, TMP: temp });
  for (const name of ["ADEPT_WIN_KEYCHAIN", "ADEPT_WIN_SANDBOX"]) delete env[name];
  const run = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [...args, hostDir], {
      cwd: start,
      env,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(status, 0, stderr);
    return JSON.parse(stdout.trim().split("\n").at(-1)!);
  };
  /** The programs of these tests that were started, as paths in `base`. */
  const ran = () =>
    (fs.readdirSync(base, { recursive: true }) as string[])
      .filter(name => name.endsWith(".ran"))
      .map(name => name.replaceAll("\\", "/"));
  return { base, start, app, hostDir, env, run, ran };
}

/** The bundle of the report, as `scripts/build.mjs` makes its own. */
async function bundleReport(app: string) {
  const outfile = path.join(app, "dist", "report.mjs");
  const contents = report(file => JSON.stringify("./" + file));
  await build({
    stdin: { contents, resolveDir: repo },
    bundle: true,
    outfile,
    platform: "node",
    format: "esm",
    target: "node24",
  });
  return outfile;
}

/** Whether the reason names the file that `app` should have, and what to do. */
const isMissing = (app: string) => (reason: string, i: number) =>
  reason.includes(path.join(app, i ? SANDBOX_EXE : KEYCHAIN_EXE) + " is missing. Install ADEPT again");

for (const programs of [true, false]) {
  const planted = programs ? "programs" : "C# sources of the helpers";

  test(`from the sources, ADEPT takes only its own files (planted ${planted})`, t => {
    const { base, hostDir, run, ran } = setUp(t, { programs });
    const entry = path.join(base, "report.mjs");
    fs.writeFileSync(
      entry,
      report(file => JSON.stringify(pathToFileURL(path.join(repo, file)).href)),
    );
    const found = run(entry);
    assert.deepEqual(ran(), []);
    if (windows) {
      assert.equal(found.keychain, true);
      assert.ok(
        [repo, hostDir].some(dir => found.sandbox?.startsWith(dir + path.sep)),
        found.sandbox,
      );
    }
    assert.equal(found.worker, path.join(repo, WORKER));
    for (const file of found.agents) assert.ok(file?.startsWith(repo + path.sep), file);
    // Only a developer has this one.
    assert.equal(found.kimi, fs.existsSync(path.join(repo, KIMI)) ? path.join(repo, KIMI) : null);
  });

  test(`a bundle without its files finds none elsewhere (planted ${planted})`, async t => {
    const { app, run, ran } = setUp(t, { programs });
    const found = run(await bundleReport(app));
    assert.deepEqual(ran(), []);
    // Without its helper the sandbox is off, and a script that needs it is refused.
    const none = windows ? null : false;
    const { why, ...rest } = found;
    assert.deepEqual(rest, { keychain: false, sandbox: none, worker: null, agents: [null, null], kimi: null });
    assert.deepEqual(why.map(isMissing(app)), windows ? [true, true] : []);
  });
}

test("a bundle finds the files of its own app", async t => {
  const { app, run, ran } = setUp(t);
  for (const name of [WORKER, ...AGENTS, ...(windows ? [KEYCHAIN_EXE, SANDBOX_EXE] : [])]) put(app, name, "own");
  const found = run(await bundleReport(app));
  assert.equal(found.worker, path.join(app, WORKER));
  assert.deepEqual(
    found.agents,
    AGENTS.map(name => path.join(app, name)),
  );
  const own = [KEYCHAIN_EXE, SANDBOX_EXE].map(name => `apps/adept/${name}.ran`);
  assert.deepEqual(ran(), windows ? own : []);
});

test("a bundle compiles no helper, also from the sources of its own app", { skip: !windows }, async t => {
  const { app, hostDir, run, ran } = setUp(t, { programs: false });
  for (const name of SOURCES) put(app, name, fs.readFileSync(path.join(repo, name), "utf8"));
  const { keychain, sandbox, why } = run(await bundleReport(app));
  assert.deepEqual({ keychain, sandbox }, { keychain: false, sandbox: null });
  assert.deepEqual(why.map(isMissing(app)), [true, true]);
  assert.deepEqual(ran(), []);
  assert.equal(fs.existsSync(path.join(hostDir, "helpers")), false);
});

test("the compiler takes nothing from the current folder", { skip: !windows }, t => {
  const { start, hostDir, env } = setUp(t, { programs: false });
  // It looks for its references there first, and this one is damaged.
  put(start, "System.dll", "planted");
  const at = JSON.stringify(pathToFileURL(path.join(repo, "packages/contracts/src/index.ts")).href);
  const code = SOURCES.map((name, i) => `compiledHelper("helper-${i}", ${JSON.stringify(name)})`).join(", ");
  const { stdout, stderr } = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import { compiledHelper } from ${at}; console.log(JSON.stringify([${code}]))`],
    { cwd: start, env, encoding: "utf8", windowsHide: true },
  );
  const helpers = path.join(hostDir, "helpers");
  assert.deepEqual(
    JSON.parse(stdout || "[]").map((file: string | null) => path.dirname(file ?? "")),
    [helpers, helpers],
    stderr,
  );
});

for (const own of [false, true])
  test(`the host serves only its own files, and those ${own ? "of its app are there" : "are missing"}`, async t => {
    const { base, app, start, hostDir, env } = setUp(t);
    const outfile = path.join(app, "dist", "host-daemon.mjs");
    await build({
      entryPoints: [path.join(repo, "apps/server/src/daemon.ts")],
      bundle: true,
      outfile,
      platform: "node",
      format: "esm",
      target: "node24",
      alias: { "sync-fetch-undici": path.join(repo, "scripts/offline-bibtex.mjs") },
      external: ["electron", "node-pty"],
    });
    // The host needs its worker to start.
    put(app, WORKER, "own");
    if (own) {
      put(app, "dist/web/index.html", "own page");
      put(app, "dist/science-mcp.mjs", "own");
      put(app, "fixtures/notebook.json", fs.readFileSync(path.join(repo, "fixtures/notebook.json"), "utf8"));
    }
    const root = path.join(base, "proj");
    fs.mkdirSync(root);
    const daemon = spawn(process.execPath, [outfile, hostDir], {
      cwd: start,
      env,
      stdio: ["ignore", "ignore", "inherit"],
      windowsHide: true,
    });
    const exited = once(daemon, "exit");
    const { client } = await (async () => {
      for (let i = 0; i < 600 && daemon.exitCode === null; i++) {
        try {
          return await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
        } catch {
          await pause(50);
        }
      }
      daemon.kill("SIGKILL");
      return assert.fail("The host does not answer");
    })();
    try {
      const page = await fetch(readHostConnectionInfo(hostDir).httpUrl + "/");
      const text = await page.text();
      if (own) assert.equal(text, "own page");
      else assert.notEqual(page.status, 200, text);

      const notebook = client.request("project.notebook");
      if (own) assert.notEqual((await notebook).length, 0);
      else await assert.rejects(notebook);

      // What the agents get: a planted server would run with their rights in every session.
      await client.request("harness.profile.register", {
        profile: {
          id: "acp:own-files",
          name: "Own files",
          builtin: false,
          tier: "experimental",
          transport: "acp",
          executable: process.execPath,
          arguments: [path.join(repo, "packages/harness-conformance/src/mock-acp-agent.ts")],
          envRefs: [],
        },
      });
      const { projectId } = await client.request("host.projects.open", { root });
      await client.request(
        "harness.session.start",
        { profileId: "acp:own-files", permissionMode: "supervised", allowUnverifiedAuth: true },
        { projectId },
      );
      const { mcpServers } = JSON.parse(fs.readFileSync(path.join(root, ".adept", "mcp.json"), "utf8"));
      assert.deepEqual(
        mcpServers["adept-science"]?.args,
        own ? [path.join(app, "dist", "science-mcp.mjs")] : undefined,
      );
    } finally {
      client.close();
      daemon.kill("SIGKILL");
      await exited;
    }
  });
