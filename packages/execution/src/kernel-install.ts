import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { appFile, digest } from "../../contracts/src/index.ts";
import { managerArtifacts, prepareManager } from "./managers.ts";
import { extract, fileDigest } from "./archives.ts";
import { z } from "zod";
import { runPythonCells } from "./python-cells.ts";

export const python = "3.14.11";
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const pinSchema = z.strictObject({
  environmentDigest: sha,
  executableDigest: sha,
  python: z.literal("Python " + python),
  lockDigest: sha,
  uv: z.string(),
  sandbox: z.string(),
});
function interpreter(dir: string) {
  const file = path.join(dir, "python", process.platform === "win32" ? "python.exe" : "bin/python3.14");
  const exe = fs.realpathSync(file);
  if (!exe.startsWith(fs.realpathSync(dir) + path.sep)) throw Error("Invalid kernel location");
  return exe;
}
export function lockFileDigest(filePath = appFile("science/ipykernel.lock")): string {
  return digest(Buffer.from(fs.readFileSync(filePath, "utf8").replaceAll("\r\n", "\n"), "utf8"));
}
export function kernelFolder(hostDir: string, lockHash = lockFileDigest()) {
  return path.join(hostDir, "toolchains", "ipykernel-" + python + "-" + lockHash.slice(0, 12));
}
export function kernelProfile(hostDir: string) {
  const lockDigest = lockFileDigest();
  const dir = kernelFolder(hostDir, lockDigest);
  const pin = pinSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, "profile.json"), "utf8")));
  if (pin.lockDigest !== lockDigest) throw Error("Kernel lock changed");
  return { ...pin, exe: interpreter(dir), dependencies: path.join(dir, "packages") };
}
export async function installKernel(hostDir: string, signal?: AbortSignal) {
  const root = path.join(hostDir, "toolchains");
  const [uv] = managerArtifacts(process.platform + "-" + process.arch);
  const bundled = path.join(appFile("science"), "managers");
  const packaged = fs.existsSync(bundled);
  const archive = await prepareManager(packaged ? bundled : path.join(root, "managers"), uv, packaged, signal);
  fs.mkdirSync(root, { recursive: true });
  const lock = appFile("science/ipykernel.lock");
  const lockDigest = lockFileDigest(lock);
  const dest = kernelFolder(hostDir, lockDigest);
  async function check(dir: string, expected?: z.infer<typeof pinSchema>) {
    const exe = interpreter(dir);
    const executableDigest = await fileDigest(exe, signal);
    if (expected && expected.executableDigest !== executableDigest) throw Error("Interpreter changed");
    const result = await runPythonCells(
      root,
      {
        dependencies: path.join(dir, "packages"),
        exe,
        python: "Python " + python,
        executableDigest,
        environmentDigest: expected?.environmentDigest,
      },
      ["import platform, ipywidgets, plotly; assert platform.python_version() == '" + python + "'; a=6", "a*7"],
      signal,
    );
    const value = result.rows[1]?.outputs[0];
    if (value?.output_type !== "execute_result" || value.data["text/plain"] !== "42")
      throw Error("Kernel control failed");
    return pinSchema.parse({
      python: result.python,
      sandbox: result.sandbox,
      lockDigest,
      uv: uv.version,
      environmentDigest: result.environmentDigest,
      executableDigest,
    });
  }
  if (fs.existsSync(dest)) {
    try {
      const pin = kernelProfile(hostDir);
      if (pin.lockDigest === lockDigest) return await check(dest, pin);
    } catch {
      // Corrupted or incomplete installation: stage a clean replacement and swap atomically below.
    }
  }
  const stage = fs.mkdtempSync(path.join(root, "install-kernel-"));
  try {
    await extract(archive, stage, signal);
    const exe =
      process.platform === "win32"
        ? path.join(stage, "uv.exe")
        : path.join(stage, uv.file.replace(".tar.gz", ""), "uv");
    const profile = path.join(stage, "profile");
    fs.mkdirSync(profile);
    const deps = path.join(profile, "packages");
    const uvHome = path.join(stage, "home");
    const uvTmp = path.join(stage, "tmp");
    fs.mkdirSync(uvHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(uvTmp, { recursive: true, mode: 0o700 });
    const env: NodeJS.ProcessEnv = {
      HOME: uvHome,
      USERPROFILE: uvHome,
      LOCALAPPDATA: uvHome,
      APPDATA: uvHome,
      XDG_CACHE_HOME: uvTmp,
      XDG_DATA_HOME: uvHome,
      TMPDIR: uvTmp,
      TMP: uvTmp,
      TEMP: uvTmp,
      PATH:
        process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:/Windows", "System32") : "/usr/bin:/bin",
      ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } : {}),
      ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
    };
    const install = path.join(stage, "runtimes");
    await promisify(execFile)(
      exe,
      [
        "--no-config",
        "--no-cache",
        "python",
        "install",
        python,
        "--install-dir",
        install,
        "--no-bin",
        ...(process.platform === "win32" ? ["--no-registry"] : []),
      ],
      { cwd: stage, env, signal, timeout: 600000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
    );
    const selected = fs
      .readdirSync(install, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith("cpython-" + python + "-"));
    if (selected.length !== 1) throw Error("Unexpected Python toolchain layout");
    fs.renameSync(path.join(install, selected[0].name), path.join(profile, "python"));
    await promisify(execFile)(
      exe,
      [
        "--no-config",
        "--no-python-downloads",
        "--no-cache",
        "pip",
        "install",
        "--require-hashes",
        "--only-binary",
        ":all:",
        "--python",
        interpreter(profile),
        "--target",
        deps,
        "--link-mode",
        "copy",
        "-r",
        lock,
      ],
      { cwd: stage, env, timeout: 600000, maxBuffer: 16 * 1024 * 1024, signal, windowsHide: true },
    );
    const pin = await check(profile);
    signal?.throwIfAborted();
    fs.writeFileSync(path.join(profile, "profile.json"), JSON.stringify(pin), { flag: "wx" });
    if (fs.existsSync(dest)) {
      const backup = dest + ".broken-" + randomUUID();
      fs.renameSync(dest, backup);
      try {
        fs.renameSync(profile, dest);
      } catch (err) {
        fs.renameSync(backup, dest);
        throw err;
      }
      await fs.promises.rm(backup, { recursive: true, force: true, maxRetries: 4 });
    } else {
      fs.renameSync(profile, dest);
    }
    return pin;
  } finally {
    await fs.promises.rm(stage, { recursive: true, force: true, maxRetries: 4 });
  }
}
