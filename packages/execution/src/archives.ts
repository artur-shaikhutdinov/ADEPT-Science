import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";

const MAX_ARCHIVE_ENTRIES = 100_000;

export async function fileDigest(file: string, signal?: AbortSignal) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest("hex");
}
export async function download(url: string, destination: string, sha256: string, signal?: AbortSignal) {
  const temporary = destination + "." + randomUUID();
  try {
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(900000)]) : AbortSignal.timeout(900000),
    });
    if (!response.ok || !response.body) throw new Error("Tool download failed " + response.status);
    if (url.startsWith("https://") && response.url && !response.url.startsWith("https://"))
      throw new Error("Refused insecure HTTP redirect");
    await pipeline(
      response.body,
      async function* (chunks) {
        let size = 0;
        for await (const chunk of chunks) {
          size += chunk.length;
          if (size > 1500000000) throw new Error("Tool archive exceeds size limit");
          yield chunk;
        }
      },
      fs.createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
      { signal },
    );
    if ((await fileDigest(temporary, signal)) !== sha256) throw new Error("Tool archive digest mismatch");
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function killTarTree(pid: number | undefined) {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 3000,
      });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    // Process may have already exited.
  }
}

function runTar(tar: string, args: string[], captureStdout: boolean, signal?: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(tar, args, {
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", captureStdout ? "pipe" : "ignore", "ignore"],
      env: { SystemRoot: process.env.SystemRoot, PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin" },
    });
    let settled = false;
    let error: Error | undefined;
    const chunks: Buffer[] = [];
    let bytes = 0;
    const abort = () => {
      if (settled) return;
      error = new Error("Tool extraction aborted");
      killTarTree(child.pid);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      error = new Error("Tool extraction timed out");
      killTarTree(child.pid);
    }, 300000);
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 32 * 1024 * 1024) {
        error = new Error("Archive listing exceeds size limit");
        killTarTree(child.pid);
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", e => {
      error = e;
    });
    child.once("close", code => {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error || code !== 0) reject(error ?? new Error("Tool extraction failed"));
      else resolve(captureStdout ? Buffer.concat(chunks).toString("utf8") : "");
    });
  });
}

export async function extract(
  archive: string,
  stage: string,
  signal?: AbortSignal,
  library?: { prefix: string; root: string },
) {
  const tar =
    process.platform === "win32"
      ? path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "tar.exe")
      : "/usr/bin/tar";
  const listArgs: string[] = [];
  if (process.platform === "linux") listArgs.push("--force-local");
  listArgs.push("-tf", archive);
  const listing = await runTar(tar, listArgs, true, signal);
  const entries = listing.split(/\r?\n/).filter(Boolean);
  if (entries.length > MAX_ARCHIVE_ENTRIES) throw new Error("Archive exceeds entry count limit");
  for (const entry of entries) {
    if (
      /[\x00-\x1f\x7f]/.test(entry) ||
      entry.startsWith("/") ||
      entry.startsWith("\\") ||
      /^[A-Za-z]:/.test(entry) ||
      entry.split(/[\\/]/).includes("..")
    ) {
      throw new Error("Unsafe archive entry path: " + entry.slice(0, 120));
    }
  }
  const args: string[] = [];
  if (process.platform === "linux") args.push("--force-local");
  if (process.platform !== "win32") args.push("--no-same-owner");
  args.push("-xf", archive, "-C", stage);
  if (library) {
    if (!/^[a-zA-Z0-9_-]+-[a-f0-9]{40}$/.test(library.prefix) || !/^[a-zA-Z]+$/.test(library.root))
      throw Error("Invalid archive selection");
    const dir = library.prefix + "/" + library.root;
    args.push("--strip-components", "1", dir, dir + ".lean");
  }
  await runTar(tar, args, false, signal);
}
