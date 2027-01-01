import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { appFile, canonical, digest } from "../../contracts/src/index.ts";
import { download, extract, fileDigest } from "./archives.ts";
import { registerNative } from "./native-cells.ts";

const targets = new Map([
  ["win32-x64", ["winnt/x64", "win64.zip", "1fae8fc95e6199b3d8f6d7a3791810e45e1b3c480eb4b9f5bb211789badfc729"]],
  [
    "linux-x64",
    ["linux/x64", "linux-x86_64.tar.gz", "5c61cb4b40332cb5a3504e7779e2f5dac093caa4a1116ded19f01413f85c63e4"],
  ],
  [
    "linux-arm64",
    ["linux/aarch64", "linux-aarch64.tar.gz", "9ceb053bee6dfb8189bd40afd6925de3a9b7ff8fac8d01a5fcdd84af171ddf03"],
  ],
  [
    "darwin-arm64",
    ["mac/aarch64", "macaarch64.tar.gz", "b9f0e8450fbcb392aa3e8b43fa1fc09993665a31bf705d7ef8084f0ac4ad3765"],
  ],
  ["darwin-x64", ["mac/x64", "mac64.tar.gz", "8b3fd34d6bdb5a6ddca4e30a2640cfef96a4ab194651ed9bd849c98fafc5840e"]],
]);
const locks = {
  "Project.toml": "ab41a35710401ddce9ea4269398a197b68713365ab31e65c2537e77b4e9849f2",
  "Manifest.toml": "85d1a5eecb6bb98cd5de84670684dcd60f6183b07acb0f27a01ffe998862f248",
};
async function lockedFiles() {
  return Promise.all(
    Object.entries(locks).map(async ([name, sha]) => {
      const text = (await fs.readFile(appFile("science/julia-reference/" + name), "utf8")).replaceAll("\r\n", "\n");
      if (digest(text) !== sha) throw Error("Invalid Julia reference " + name);
      return { name, text };
    }),
  );
}
export async function juliaPlan(platform: string) {
  const target = targets.get(platform);
  if (!target) throw Error("Unsupported Julia platform");
  const [folder, suffix, sha256] = target;
  const archive = "julia-1.13.3-" + suffix;
  const [, manifest] = await lockedFiles();
  const packages = manifest.text
    .split("[[deps.")
    .slice(1)
    .map(block => ({
      name: block.split("]]")[0],
      version: block.match(/^version = "([^"]+)"/m)?.[1] ?? "stdlib",
      tree: block.match(/^git-tree-sha1 = "(\w+)"/m)?.[1] ?? null,
    }));
  const plan = {
    platform,
    archive,
    url: "https://julialang-s3.julialang.org/bin/" + folder + "/1.13/" + archive,
    sha256,
    locks,
    packages,
  };
  return { ...plan, planDigest: digest(canonical(plan)) };
}
// Only the bundled, content-pinned project is instantiated. No project paths,
// startup scripts, user depot, package builds or automatic precompilation.
export async function prepareJulia(host: string, approved?: string, signal?: AbortSignal) {
  const plan = await juliaPlan(process.platform + "-" + process.arch);
  if (approved === undefined) return plan;
  if (approved !== plan.planDigest) throw Error("Changed Julia package plan");
  signal?.throwIfAborted();
  const base = path.join(host, "toolchains");
  await fs.mkdir(base, { recursive: true, mode: 0o700 });
  const archive = path.join(base, plan.archive);
  const cached = await fs.lstat(archive).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return null;
  });
  if (!cached) await download(plan.url, archive, plan.sha256, signal);
  else if (!cached.isFile() || (await fileDigest(archive, signal)) !== plan.sha256)
    throw Error("Julia archive integrity failure");
  const dir = await fs.mkdtemp(path.join(base, "jl-"));
  try {
    await extract(archive, dir, signal);
    const [name, ...rest] = await fs.readdir(dir);
    if (!name || rest.length) throw Error("Unexpected Julia distribution");
    const root = path.join(dir, name);
    const exe = path.join(root, "bin", process.platform === "win32" ? "julia.exe" : "julia");
    const project = path.join(dir, "project"),
      depot = path.join(dir, "depot");
    await fs.mkdir(project);
    const files = await lockedFiles();
    for (const f of files) await fs.writeFile(path.join(project, f.name), f.text, { flag: "wx" });
    await promisify(execFile)(
      exe,
      [
        "--startup-file=no",
        "--history-file=no",
        "-e",
        'using Pkg; @assert VERSION == v"1.13.3"; Pkg.instantiate(;allow_build=false,allow_autoprecomp=false,julia_version_strict=true)',
      ],
      {
        cwd: dir,
        env: {
          SystemRoot: process.env.SystemRoot,
          PATH: path.dirname(exe),
          HOME: dir,
          USERPROFILE: dir,
          TMPDIR: dir,
          TEMP: dir,
          TMP: dir,
          JULIA_PROJECT: project,
          JULIA_DEPOT_PATH: depot,
          JULIA_LOAD_PATH: "@stdlib",
          JULIA_PKG_PRECOMPILE_AUTO: "0",
          JULIA_PKG_SERVER: "https://pkg.julialang.org",
        },
        windowsHide: true,
        signal,
        timeout: 900000,
        maxBuffer: 4194304,
      },
    );
    for (const f of files)
      if ((await fs.readFile(path.join(project, f.name), "utf8")) !== f.text)
        throw Error("Julia lock changed during installation");
    // In-process bridge only. Never discover a system Jupyter or install a kernelspec.
    const pkg = path.join(depot, "packages", "IJulia");
    const [slug, ...others] = await fs.readdir(pkg);
    if (!slug || others.length) throw Error("Unexpected IJulia layout");
    await fs.writeFile(path.join(pkg, slug, "deps", "deps.jl"), 'const IJULIA_DEBUG = false\nconst JUPYTER = ""\n', {
      flag: "wx",
    });
    signal?.throwIfAborted();
    return {
      ...(await registerNative(host, "julia", root, project, depot, true, plan.planDigest, signal)),
      planDigest: plan.planDigest,
    };
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
