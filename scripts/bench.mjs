import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, execFileSync } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";

const release = path.resolve(process.env.ADEPT_RELEASE || "release");
const comparator = process.argv.includes("--webview");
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
    platform === "win32" ? f.endsWith(".exe") : platform === "darwin" ? f.endsWith(".dmg") : f.endsWith(".AppImage"),
  );
if (!exe || !installer) throw Error("Package the desktop first. Missing executable or installer in release/.");
const packaged = path.join(release, exe);
const executable = comparator
  ? path.resolve("comparison/target/release/adept-webview" + (platform === "win32" ? ".exe" : ""))
  : packaged;
const node = comparator ? process.execPath : packaged;
const cli = comparator
  ? path.resolve("dist/cli.mjs")
  : path.join(path.dirname(packaged), platform === "darwin" ? "../Resources" : "resources", "app", "dist", "cli.mjs");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT научный проект "));
const hostDir = path.join(root, "host");
const command = (project, method, ...args) =>
  JSON.parse(
    execFileSync(node, [cli, method, project, ...args.map(String)], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ADEPT_HOST_DIR: hostDir },
      encoding: "utf8",
      timeout: 90000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    }),
  );
const projects = new Set();
const desktops = [];
const budgets = { coldMedianMs: 3000, idleMiB: 350, installerMiB: 200, inputP95Ms: 100 };
const report = {
  sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  os: os.platform() + " " + os.release(),
  architecture: os.arch(),
  cpu: os.cpus()[0].model,
  cores: os.cpus().length,
  ramMiB: Math.round(os.totalmem() / 1048576),
  shell: comparator ? "Rust/WebView" : "Electron",
  method:
    "Five process-cold launches with new projects and profiles. OS caches retained. External RSS sample of desktop descendants plus service with deduplicated PIDs. Browser editing command to next animation frame including event-loop scheduling lag while consuming 100000 lines.",
  budgets,
  startups: [],
  idleSamples: [],
  inputSamples: [],
};
async function launch(project, mode, index) {
  const profile = path.join(root, "profile-" + index),
    file = path.join(root, "measurement-" + index + ".json");
  fs.mkdirSync(profile, { recursive: true });
  projects.add(project);
  const start = Date.now();
  const child = spawn(executable, [], {
    env: {
      ...process.env,
      ADEPT_NODE: process.execPath,
      ADEPT_DIST: path.resolve("dist"),
      ADEPT_HOST_DIR: hostDir,
      ADEPT_PROJECT: project,
      ADEPT_PROFILE: profile,
      ADEPT_PROBE_FILE: file,
      ADEPT_PROBE_MODE: mode,
    },
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  desktops.push(child);
  let diagnostics = "";
  child.stderr.on("data", data => {
    diagnostics = (diagnostics + data).slice(-3000);
  });
  let timedOut = false;
  const timeout = setTimeout(
    () => {
      timedOut = true;
      child.kill();
    },
    mode === "reconnect" ? 120000 : 50000,
  );
  let memory = null,
    windowClosed;
  const closed = new Promise(resolve => {
    windowClosed = resolve;
  });
  const observe = setInterval(() => {
    if (fs.existsSync(file + ".closed")) windowClosed({ code: 0, windowClosed: true });
    if (!fs.existsSync(file) || fs.existsSync(file + ".ack")) return;
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (mode === "startup" && data.daemon)
        memory = JSON.parse(
          execFileSync(
            process.env.ADEPT_PYTHON || "python",
            ["scripts/memory.py", String(child.pid), String(data.daemon.pid)],
            { encoding: "utf8", windowsHide: true },
          ),
        );
      fs.writeFileSync(file + ".ack", "");
    } catch (e) {
      diagnostics += String(e);
    }
  }, 70);
  let exit;
  const exited = new Promise((ok, fail) => {
    child.on("error", fail);
    child.on("exit", (code, signal) => ok({ code, signal }));
  });
  try {
    exit = await Promise.race([exited, closed]);
  } finally {
    clearTimeout(timeout);
    clearInterval(observe);
  }
  if (!fs.existsSync(file)) {
    const steps = fs.existsSync(file + ".stage") ? fs.readFileSync(file + ".stage", "utf8") : "";
    throw Error(
      "Desktop probe " +
        mode +
        " failed: " +
        JSON.stringify({ binary: path.basename(executable), exit, timedOut }) +
        " " +
        steps +
        " " +
        diagnostics,
    );
  }
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  if (data.error) throw Error(data.error);
  if (exit.code !== 0) throw Error("Unexpected desktop exit " + JSON.stringify(exit));
  if (mode === "startup" && !memory) throw Error("Idle measurement failed: " + diagnostics);
  return { ...data, memory, elapsed: data.ready - start };
}
try {
  for (let i = 0; i < 5; i++) {
    const project = path.join(root, "cold-" + i);
    const r = await launch(project, "startup", i);
    report.startups.push(r.elapsed);
    report.idleSamples.push(r.memory.bytes / 1048576);
    command(project, "shutdown");
    projects.delete(project);
  }
  const original = path.join(root, "original"),
    project = path.join(root, "restored"),
    archive = path.join(root, "portable.json");
  projects.add(original);
  const history = command(original, "demo");
  command(original, "export", archive);
  // Restore prints no response, so run this offline command directly.
  execFileSync(node, [cli, "restore", project, archive], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    windowsHide: true,
  });
  assert.deepEqual(command(project, "inspect"), history);
  const evidence = command(project, "evidence", "R2");
  const inspected = await launch(project, "science", "science");
  assert.deepEqual(inspected.review.execution, evidence.manifest.attempt);
  for (const field of ["input", "source", "environment", "svg"])
    assert.deepEqual(inspected.review[field], evidence[field]);
  assert.deepEqual(
    inspected.review.checks,
    evidence.manifest.checks.map(c => c.name + " · " + (c.passed ? "Passed" : "Failed")),
  );
  report.review = {
    sequence: history.sequence,
    accepted: history.accepted,
    figure: evidence.manifest.artifact,
    execution: inspected.review.execution,
  };
  const first = await launch(project, "load", 5);
  const j = command(project, "job");
  assert.equal(j.id, first.job.id);
  assert.equal(j.state, "running");
  assert.equal(command(project, "ping").pid, first.daemon.pid);
  const part = command(project, "lines", j.id, first.cursor, 1000);
  part.lines.forEach((line, i) => assert.equal(line, String(first.cursor + i).padStart(6, "0")));
  const second = await launch(project, "reconnect", 6);
  assert.equal(second.daemon.pid, first.daemon.pid);
  assert.equal(second.job.id, j.id);
  assert.equal(second.cursor, 100000);
  assert.equal(second.history, command(project, "inspect").sequence);
  report.inputSamples = first.samples;
  report.reconnected = {
    beforeClose: first.cursor,
    cliNext: part.next,
    afterReopen: second.cursor,
    servicePid: first.daemon.pid,
  };
  const quantile = (v, f) => v.slice().sort((a, b) => a - b)[Math.ceil(v.length * f) - 1];
  report.observed = {
    coldMedianMs: quantile(report.startups, 0.5),
    idleMiB: Math.max(...report.idleSamples),
    installerMiB: comparator ? null : fs.statSync(path.join(release, installer)).size / 1048576,
    inputP95Ms: quantile(first.samples, 0.95),
  };
  report.exceeded = Object.keys(budgets).filter(k => report.observed[k] > budgets[k]);
  console.log(JSON.stringify({ observed: report.observed, exceeded: report.exceeded }));
  // Budget misses require an explicit shell comparison and disposition in the release gate.
} catch (e) {
  report.error = e.message;
  console.error(e);
  process.exitCode = 1;
} finally {
  for (const project of projects) {
    try {
      const j = command(project, "job");
      if (j?.state === "running") {
        command(project, "cancel", j.id);
        await pause(400);
      }
      command(project, "shutdown");
    } catch {
      // The benchmark result is already printed; a project that does not answer the shutdown is torn down with the host.
    }
  }
  const live = () => desktops.filter(child => child.exitCode === null && child.signalCode === null);
  for (let n = 0; n < 150 && live().length; n++) await pause(100);
  if (live().length) {
    report.error ??= "Desktop process survived service shutdown";
    process.exitCode = 1;
    for (const child of live()) child.kill();
  }
  fs.writeFileSync(
    path.join(release, comparator ? "webview-measurements.json" : "p0-measurements.json"),
    JSON.stringify(report, null, 2),
  );
  await pause(200);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
