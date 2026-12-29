import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { checkLeanFile } from "./lean.ts";

export const version = "4.37.1";
const releases = new Map([
  ["win32-x64", ["windows", "9d68c16e1b2c98cc7ffd6540ffaa1c4bc58cb0690263a7d7c892fe9d329df463"]],
  ["linux-x64", ["linux", "dd354d8f12414de3ca9c53290c70c38f4272bd6d6c9b659da24fd3438873bea1"]],
  ["darwin-x64", ["darwin", "ec5de78c1ee5749b68de230e7181211d99ab79517b674d63f05ddeee94682b27"]],
  ["darwin-arm64", ["darwin_aarch64", "0df6123af7fc756bd9f5688afebf700f1bf6412d997e581b27e341afb45c8a75"]],
]);
export async function fileDigest(file: string, signal?: AbortSignal) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest("hex");
}
async function download(url: string, destination: string, sha256: string, signal?: AbortSignal) {
  const temporary = destination + "." + randomUUID();
  try {
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(900000)]) : AbortSignal.timeout(900000),
    });
    if (!response.ok || !response.body) throw new Error("Lean download failed " + response.status);
    await pipeline(
      response.body,
      async function* (chunks) {
        let size = 0;
        for await (const chunk of chunks) {
          size += chunk.length;
          if (size > 1500000000) throw new Error("Lean archive exceeds size limit");
          yield chunk;
        }
      },
      fs.createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
      { signal },
    );
    if ((await fileDigest(temporary, signal)) !== sha256) throw new Error("Lean archive digest mismatch");
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export async function installLean(hostDir: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const release = releases.get(process.platform + "-" + process.arch);
  if (!release) throw new Error("Unsupported Lean platform");
  const [platform, sha256] = release;
  const folder = "lean-" + version + "-" + platform;
  const file = folder + (platform === "windows" ? ".zip" : ".tar.zst");
  const tools = path.join(hostDir, "toolchains");
  const cache = path.join(tools, "archives");
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
  const archive = path.join(cache, file);
  const installed = path.join(tools, "lean-" + version);
  const exe = process.platform === "win32" ? "bin/lean.exe" : "bin/lean";
  const activate = async (prefix: string, executableSha256: string) => {
    const receipt = await checkLeanFile(
      { prefix, executableSha256, version },
      { source: "theorem identity (x : Nat) : x = x := rfl", theorem: "identity", stagingRoot: tools, signal },
    );
    if (receipt.status !== "verified")
      throw new Error("Lean control theorem failed: " + (receipt.error ?? receipt.status));
    return { version, executableSha256, sandbox: receipt.sandbox };
  };
  if (fs.existsSync(installed))
    return activate(installed, fs.readFileSync(path.join(installed, "lean.sha256"), "utf8").trim());
  if (!fs.existsSync(archive))
    await download(
      "https://github.com/leanprover/lean4/releases/download/v" + version + "/" + file,
      archive,
      sha256,
      signal,
    );
  if ((await fileDigest(archive, signal)) !== sha256) throw new Error("Lean archive digest mismatch");
  const stage = fs.mkdtempSync(path.join(tools, "prepare-"));
  try {
    const tar =
      process.platform === "win32"
        ? path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "tar.exe")
        : "/usr/bin/tar";
    await new Promise<void>((resolve, reject) => {
      const child = spawn(tar, ["-xf", archive, "-C", stage], {
        windowsHide: true,
        stdio: "ignore",
        signal,
        timeout: 300000,
        env: { SystemRoot: process.env.SystemRoot, PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin" },
      });
      let error: Error | undefined;
      child.on("error", e => {
        error = e;
      });
      child.once("close", code =>
        error || code !== 0 ? reject(error ?? new Error("Lean extraction failed")) : resolve(),
      );
    });
    const prefix = path.join(stage, folder);
    const executableSha256 = await fileDigest(path.join(prefix, exe), signal);
    const result = await activate(prefix, executableSha256);
    fs.writeFileSync(path.join(prefix, "lean.sha256"), executableSha256, { flag: "wx" });
    signal?.throwIfAborted();
    fs.renameSync(prefix, installed);
    return result;
  } finally {
    await fs.promises.rm(stage, { recursive: true, force: true, maxRetries: 4 });
  }
}
