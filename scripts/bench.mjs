// The size of the installer, and a round trip of the CLI in the packaged app with a host of its own. It measured the
// window too (start, memory, input) until V-05 replaced the page that reported to it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";

// p0.yml still asks for it. The Rust shell in comparison/ was only compared by the measurements of the window.
if (process.argv.includes("--webview"))
  throw Error("The comparison of the shells went with the measurements of the window");

const release = path.resolve(process.env.ADEPT_RELEASE || "release");
const files = fs.readdirSync(release, { recursive: true }).map(String);
const platform = process.platform;
const exe = files.find(f =>
  platform === "win32"
    ? /win[^/\\]*-unpacked[/\\]adept[- ]science\.exe$/i.test(f)
    : platform === "darwin"
      ? /\.app\/Contents\/MacOS\/[^/]+$/.test(f)
      : /linux[^/]*-unpacked\/adept-science$/.test(f),
);
const installer = fs
  .readdirSync(release)
  .find(f =>
    platform === "win32"
      ? /-Setup-.*\.exe$/.test(f)
      : platform === "darwin"
        ? f.endsWith(".dmg")
        : f.endsWith(".AppImage"),
  );
if (!exe || !installer) throw Error("Package the desktop first. Missing executable or installer in release/.");
const packaged = path.join(release, exe);
const cli = path.join(
  path.dirname(packaged),
  platform === "darwin" ? "../Resources" : "resources",
  "app",
  "dist",
  "cli.mjs",
);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT научный проект "));
let hostDir = path.join(root, "host");
const run = (method, ...args) =>
  execFileSync(packaged, [cli, method, ...args.map(String)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ADEPT_HOST_DIR: hostDir },
    encoding: "utf8",
    timeout: 90000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
const command = (method, ...args) => JSON.parse(run(method, ...args));
const budgets = { installerMiB: 200 };
const report = {
  sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  os: os.platform() + " " + os.release(),
  architecture: os.arch(),
  cpu: os.cpus()[0].model,
  cores: os.cpus().length,
  ramMiB: Math.round(os.totalmem() / 1048576),
  method: "Size of the installer. Export, restore and a log of 100000 lines by the CLI of the packaged app.",
  budgets,
};
let job, project;
try {
  const original = path.join(root, "original"),
    archive = path.join(root, "portable.json");
  project = path.join(root, "restored");
  // `adept demo` writes only into a project with this mark.
  fs.mkdirSync(path.join(original, ".adept"), { recursive: true });
  const mark = { kind: "oscillator", testFixture: true };
  fs.writeFileSync(path.join(original, ".adept", "sample-project.json"), JSON.stringify(mark));
  const history = command("demo", original);
  command("export", original, archive);
  const evidence = command("evidence", original, "R2");
  // As on another computer: one host does not open two folders with the same project.
  command("shutdown");
  hostDir = path.join(root, "second-host");
  // It prints no response.
  run("restore", project, archive);
  assert.deepEqual(command("inspect", project), history);
  assert.deepEqual(command("evidence", project, "R2"), evidence);
  report.review = {
    sequence: history.sequence,
    accepted: history.accepted,
    execution: evidence.manifest.attempt,
  };

  // Every command is a client of its own, so the log goes on in the host without one.
  const count = 100000;
  const service = command("ping").pid;
  job = command("load", project, count, 5);
  const read = [];
  for (const started = Date.now(); read.length < count;) {
    if (Date.now() - started > 120000) throw Error(`The log has stopped at line ${read.length}`);
    const part = command("lines", project, job.id, read.length, 5000);
    read.push(...part.lines);
    assert.equal(part.next, read.length);
  }
  read.forEach((line, i) => assert.equal(line, String(i).padStart(6, "0")));
  while (command("job", project).state === "running") await pause(100);
  assert.deepEqual([command("job", project).state, command("job", project).lines], ["completed", count]);
  assert.equal(command("ping").pid, service, "one host for all commands");
  report.log = { lines: read.length, servicePid: service };

  report.observed = { installerMiB: fs.statSync(path.join(release, installer)).size / 1048576 };
  report.exceeded = Object.keys(budgets).filter(k => report.observed[k] > budgets[k]);
  console.log(JSON.stringify({ observed: report.observed, exceeded: report.exceeded }));
  // Budget misses require an explicit disposition in the release gate.
} catch (e) {
  report.error = e.message;
  console.error(e);
  process.exitCode = 1;
} finally {
  try {
    // The host does not stop during a log.
    if (job) command("cancel", project, job.id);
    await pause(400);
    command("shutdown");
  } catch {
    // The result is already printed, and without a host there is nothing to stop.
  }
  fs.writeFileSync(path.join(release, "p0-measurements.json"), JSON.stringify(report, null, 2));
  await pause(200);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
