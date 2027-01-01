import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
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
  await new Promise<void>((resolve, reject) => {
    const args = ["-xf", archive, "-C", stage];
    if (library) {
      if (!/^[a-zA-Z0-9_-]+-[a-f0-9]{40}$/.test(library.prefix) || !/^[a-zA-Z]+$/.test(library.root))
        throw Error("Invalid archive selection");
      const dir = library.prefix + "/" + library.root;
      args.push("--strip-components", "1", dir, dir + ".lean");
    }
    const child = spawn(tar, args, {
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
      error || code !== 0 ? reject(error ?? new Error("Tool extraction failed")) : resolve(),
    );
  });
}
