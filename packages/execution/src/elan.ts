import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { appFile } from "../../contracts/src/index.ts";
import { extract } from "./archives.ts";
import { managerArtifacts, prepareManager } from "./managers.ts";

// Resolve the already checksum-verified release through a private elan home.
// No default toolchain, profile, PATH or proxy binaries are written to the user's home.
export async function resolveLeanRelease(tools: string, prefix: string, version: string, signal?: AbortSignal) {
  const [, artifact] = managerArtifacts(process.platform + "-" + process.arch);
  const bundled = appFile("science/managers");
  const packaged = await fs.stat(bundled).then(
    s => s.isDirectory(),
    (e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return false;
    },
  );
  const archive = await prepareManager(packaged ? bundled : path.join(tools, "managers"), artifact, packaged, signal);
  const stage = await fs.mkdtemp(path.join(tools, "resolve-"));
  const name = "adept-" + version.replaceAll(".", "-");
  const suffix = process.platform === "win32" ? ".exe" : "";
  try {
    await extract(archive, stage, signal);
    const manager = path.join(stage, "elan" + suffix);
    await fs.rename(path.join(stage, "elan-init" + suffix), manager);
    const run = async (...args: string[]) =>
      (
        await promisify(execFile)(manager, args, {
          cwd: stage,
          signal,
          windowsHide: true,
          timeout: 30000,
          maxBuffer: 65536,
          env: {
            SystemRoot: process.env.SystemRoot,
            HOME: stage,
            USERPROFILE: stage,
            ELAN_HOME: path.join(stage, "state"),
            ELAN_TOOLCHAIN: name,
            TMPDIR: stage,
            TMP: stage,
            TEMP: stage,
          },
        })
      ).stdout.trim();
    if (!(await run("--version")).startsWith("elan " + artifact.version.slice(1) + " "))
      throw Error("Unexpected elan version");
    await run("toolchain", "link", name, prefix);
    for (const tool of ["lean", "lake"]) {
      const actual = await fs.realpath(await run("which", tool));
      const expected = await fs.realpath(path.join(prefix, "bin", tool + suffix));
      if (actual !== expected) throw Error("Unexpected elan toolchain selection");
    }
    return { version: artifact.version, archiveDigest: artifact.sha256, toolchain: "leanprover/lean4:v" + version };
  } finally {
    await fs.rm(stage, { recursive: true, force: true, maxRetries: 5 });
  }
}
