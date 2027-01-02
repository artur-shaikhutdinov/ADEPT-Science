import { resolveLeanRelease } from "./elan.ts";
import { fileDigest, download, extract } from "./archives.ts";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { checkLeanFile } from "./lean.ts";

export const version = "4.37.1";
const releases = new Map([
  ["win32-x64", ["windows", "9d68c16e1b2c98cc7ffd6540ffaa1c4bc58cb0690263a7d7c892fe9d329df463"]],
  ["linux-x64", ["linux", "dd354d8f12414de3ca9c53290c70c38f4272bd6d6c9b659da24fd3438873bea1"]],
  ["darwin-x64", ["darwin", "ec5de78c1ee5749b68de230e7181211d99ab79517b674d63f05ddeee94682b27"]],
  ["darwin-arm64", ["darwin_aarch64", "0df6123af7fc756bd9f5688afebf700f1bf6412d997e581b27e341afb45c8a75"]],
]);
export function leanDistribution() {
  const release = releases.get(process.platform + "-" + process.arch);
  if (!release) throw new Error("Unsupported Lean platform");
  const [platform, sha256] = release;
  const folder = "lean-" + version + "-" + platform;
  const file = folder + (platform === "windows" ? ".zip" : ".tar.zst");
  return {
    file,
    folder,
    sha256,
    url: "https://github.com/leanprover/lean4/releases/download/v" + version + "/" + file,
  };
}
export async function installLean(hostDir: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { file, folder, sha256, url } = leanDistribution();
  const tools = path.join(hostDir, "toolchains");
  const cache = path.join(tools, "archives");
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
  const archive = path.join(cache, file);
  const installed = path.join(tools, "lean-" + version);
  const exe = process.platform === "win32" ? "bin/lean.exe" : "bin/lean";
  const activate = async (prefix: string, executableSha256: string) => {
    const manager = await resolveLeanRelease(tools, prefix, version, signal);
    const receipt = await checkLeanFile(
      { prefix, executableSha256, version },
      { source: "theorem identity (x : Nat) : x = x := rfl", theorem: "identity", stagingRoot: tools, signal },
    );
    if (receipt.status !== "verified")
      throw new Error("Lean control theorem failed: " + (receipt.error ?? receipt.status));
    return { version, executableSha256, sandbox: receipt.sandbox, manager };
  };
  const lake = process.platform === "win32" ? "bin/lake.exe" : "bin/lake";
  const existing = fs.existsSync(installed);
  const receipt = path.join(installed, "lake.sha256");
  if (existing && fs.existsSync(receipt)) {
    try {
      if ((await fileDigest(path.join(installed, lake), signal)) === fs.readFileSync(receipt, "utf8").trim()) {
        return await activate(installed, fs.readFileSync(path.join(installed, "lean.sha256"), "utf8").trim());
      }
    } catch {
      // Corrupted or incomplete Lean directory: fall through to fresh verified archive rebuild.
    }
  }
  if (!fs.existsSync(archive)) await download(url, archive, sha256, signal);
  if ((await fileDigest(archive, signal)) !== sha256) throw new Error("Lean archive digest mismatch");
  const stage = fs.mkdtempSync(path.join(tools, "prepare-"));
  try {
    await extract(archive, stage, signal);
    const prefix = path.join(stage, folder);
    const executableSha256 = await fileDigest(path.join(prefix, exe), signal);
    const lakeDigest = await fileDigest(path.join(prefix, lake), signal);
    // Upgrade an existing pre-Lake installation if intact; otherwise replace corrupted installs atomically.
    if (existing && !fs.existsSync(receipt)) {
      try {
        if (
          (await fileDigest(path.join(installed, lake), signal)) === lakeDigest &&
          fs.readFileSync(path.join(installed, "lean.sha256"), "utf8").trim() === executableSha256
        ) {
          const result = await activate(installed, executableSha256);
          fs.writeFileSync(receipt, lakeDigest, { flag: "wx" });
          return result;
        }
      } catch {
        // Fall through to atomic replacement from verified archive.
      }
    }
    fs.writeFileSync(path.join(prefix, "lake.sha256"), lakeDigest, { flag: "wx" });
    const result = await activate(prefix, executableSha256);
    fs.writeFileSync(path.join(prefix, "lean.sha256"), executableSha256, { flag: "wx" });
    signal?.throwIfAborted();
    if (fs.existsSync(installed)) {
      const backup = installed + ".broken-" + randomUUID();
      fs.renameSync(installed, backup);
      try {
        fs.renameSync(prefix, installed);
      } catch (err) {
        fs.renameSync(backup, installed);
        throw err;
      }
      await fs.promises.rm(backup, { recursive: true, force: true, maxRetries: 4 });
    } else {
      fs.renameSync(prefix, installed);
    }
    return result;
  } finally {
    await fs.promises.rm(stage, { recursive: true, force: true, maxRetries: 4 });
  }
}
