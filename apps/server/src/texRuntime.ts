import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { digest, normalizeSandboxGrant } from "../../../packages/contracts/src/index.ts";
import { buildWindowsSpawn, probeWindowsSandbox } from "../../../packages/execution/src/sandbox-win.ts";

const engineHash = "fb4ceddc5d95baa4088e0f6400cbae7dd0aa72c3010d002bd3d7509d15384850";
const noticesHash = "c73ee3770f54c2554978a2a912be04eb23468461f94c7badeaff4070c0eabe35";
const bundleHash = "937f5102d659b23fe264f8869c1bd6f208174d98e0e6a7a9ae4fdfbf3b28cdae";
const home = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  import.meta.url.endsWith(".ts") ? "../../../dist" : ".",
  "scientific-publishing",
);
export async function verifyKit(root: string, copyTo?: string) {
  const raw = await fs.readFile(path.join(root, "files.json"));
  if (digest(raw) !== bundleHash) throw Error("TeX resource manifest mismatch");
  const files: { file: string; sha256: string }[] = JSON.parse(raw.toString());
  async function check(name: string, hash: string) {
    const source = path.join(root, name);
    if (!(await fs.lstat(source)).isFile()) throw Error("Missing TeX resource " + name);
    const data = await fs.readFile(source);
    if (digest(data) !== hash) throw Error("Invalid TeX resource " + name);
    if (copyTo) await fs.writeFile(path.join(copyTo, name), data, { flag: "wx" });
  }
  await check("tectonic.exe", engineHash);
  await check("engine-notices.txt", noticesHash);
  if (copyTo) await fs.mkdir(path.join(copyTo, "bundle"));
  for (const entry of files) await check(path.join("bundle", entry.file), entry.sha256);
  if (copyTo) await fs.writeFile(path.join(copyTo, "bundle", "SHA256SUM"), bundleHash + "\n");
  return { engineHash, noticesHash, bundleHash, files: files.length };
}
let currentProbe: Promise<Awaited<ReturnType<typeof probeKit>>> | undefined;
export function texStatus(root = home) {
  if (root !== home) return probeKit(root);
  return (currentProbe ??= probeKit(root).finally(() => {
    currentProbe = undefined;
  }));
}
async function probeKit(root: string) {
  if (process.platform !== "win32" || process.arch !== "x64")
    return {
      available: false,
      reason: "No pinned TeX engine for this platform",
    };
  try {
    const kit = await verifyKit(root);
    const { report } = probeWindowsSandbox();
    if (report.driver !== "win-job-appcontainer")
      return {
        ...kit,
        available: false,
        driver: report.driver,
        reason: "AppContainer unavailable",
      };
    try {
      await compilePaper(
        "\\documentclass{article}\\begin{document}ADEPT\\end{document}",
        new AbortController().signal,
        root,
      );
      return { ...kit, available: true, driver: report.driver };
    } catch (e) {
      const reason = String(e).includes("Unable to find standard directories")
        ? "Tectonic could not resolve its configuration directory in AppContainer"
        : "Isolated TeX probe failed";
      return { ...kit, available: false, driver: report.driver, reason };
    }
  } catch {
    return { available: false, reason: "TeX resources absent or damaged" };
  }
}
export async function compilePaper(source: string, signal: AbortSignal, root = home) {
  if (process.platform !== "win32" || process.arch !== "x64") throw Error("No pinned TeX engine for this platform");
  const { report, helper } = probeWindowsSandbox();
  if (!helper || report.driver !== "win-job-appcontainer") throw Error("TeX requires Windows AppContainer");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "adept-tex-"));
  try {
    const attemptIn = path.join(dir, "in"),
      attemptOut = path.join(dir, "out"),
      attemptTmp = path.join(dir, "tmp");
    for (const d of [attemptIn, attemptOut, attemptTmp]) await fs.mkdir(d);
    const kit = await verifyKit(root, attemptIn);
    await fs.writeFile(path.join(attemptIn, "manuscript.tex"), source);
    // Nothing waits between this and the listener for the signal below, which does not hear an earlier abort.
    signal.throwIfAborted();
    const grant = normalizeSandboxGrant({
      requireOsSandbox: true,
      network: "deny",
      timeoutMs: 60000,
      maxProcesses: 1,
      maxMemoryMiB: 1024,
      maxOutputBytes: 1024 * 1024,
      allowEnv: [],
    });
    const spec = buildWindowsSpawn({
      runtime: "tectonic",
      runtimeExe: path.join(attemptIn, "tectonic.exe"),
      runtimeArgs: ["--untrusted", "--only-cached", "-b", "../in/bundle", "--outdir", "."],
      entrypointLogical: "manuscript.tex",
      scriptArgs: [],
      attemptIn,
      attemptOut,
      attemptTmp,
      probe: report,
      helper,
      grant,
      env: {
        TECTONIC_CACHE_DIR: attemptTmp,
        HOME: attemptTmp,
        APPDATA: attemptTmp,
        USERPROFILE: attemptTmp,
        ProgramData: attemptTmp,
        USERNAME: "ADEPT",
        HOMEDRIVE: path.parse(attemptTmp).root.slice(0, 2),
        HOMEPATH: attemptTmp.slice(2),
      },
    });
    const log = await new Promise<string>((resolve, reject) => {
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        windowsHide: true,
        stdio: "pipe",
      });
      const chunks: Buffer[] = [];
      let size = 0;
      const stop = () => {
        if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end("KILL\n");
      };
      // A helper that ends early closes the pipe. Its exit code says what happened.
      child.stdin.on("error", () => {});
      signal.addEventListener("abort", stop, { once: true });
      const timer = setTimeout(stop, grant.timeoutMs + 2000);
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (b: Buffer) => {
          size += b.length;
          if (size <= grant.maxOutputBytes) chunks.push(b);
          else stop();
        });
      child.on("error", reject);
      child.on("close", code => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        const msg = Buffer.concat(chunks).toString().replaceAll(dir, "[work]");
        if (signal.aborted) reject(Error("TeX cancelled"));
        else if (code !== 0 || size > grant.maxOutputBytes) reject(Error("TeX failed: " + msg.slice(-1500)));
        else resolve(msg);
      });
    });
    if (/undefined references|undefined citations|missing character|(?:citation|reference) .+ undefined/i.test(log))
      throw Error("Unresolved references or missing glyphs");
    const out = path.join(attemptOut, "manuscript.pdf");
    const stat = await fs.lstat(out);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw Error("Invalid PDF size");
    const bytes = await fs.readFile(out);
    if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw Error("Invalid PDF");
    return { kit, log, bytes, hash: digest(bytes) };
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 12 });
  }
}
