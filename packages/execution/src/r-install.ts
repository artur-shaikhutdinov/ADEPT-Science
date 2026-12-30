import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { canonical, digest } from "../../contracts/src/index.ts";
import { download, fileDigest } from "./archives.ts";
import { registerNative } from "./native-cells.ts";

const release = "2.10.0-0";
const targets: Record<string, [string, string]> = {
  "win32-x64": ["win-64", "f8b4284bd4eb1134122eaf93b3ea6c7be567e596de5829e1a6f478e34e41974a"],
  "darwin-x64": ["osx-64", "7145a006d7885546b4e3fdfb5115eafa8a8a19b7e11f3d1fdb7ae3ac25bae2dc"],
  "darwin-arm64": ["osx-arm64", "ac64879196cd2dac613001da3ca6692d50a2ae1610abea22de054de24dae6476"],
  "linux-x64": ["linux-64", "443d1d661dae658b6759b11202ab3f914678e4a0fff571d27c0d574182d1b520"],
};
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const item = z.object({
  name: z.string().regex(/^[a-z0-9_.-]+$/),
  version: z.string().regex(/^[a-zA-Z0-9_.+!-]+$/),
  url: z
    .string()
    .regex(
      /^https:\/\/conda\.anaconda\.org\/conda-forge\/(?:noarch|win-64|linux-64|osx-64|osx-arm64)\/[a-zA-Z0-9_.+-]+\.(?:conda|tar\.bz2)$/,
    ),
  sha256: hash,
  size: z.number().int().positive().max(1500000000),
});
const specs = ["r-base=4.6.2", "r-irkernel=1.3.2", "r-renv=1.3.1"];
export function rPlan(platform: string, raw: unknown) {
  const config = targets[platform];
  if (!config) throw Error("Unsupported R platform");
  const [subdir, managerDigest] = config;
  const packages = z.array(item).max(512).parse(raw);
  const names = new Set(packages.map(p => p.name));
  const bytes = packages.reduce((n, p) => n + p.size, 0);
  if (
    names.size !== packages.length ||
    bytes > 4_000_000_000 ||
    packages.some(p => !p.url.includes("/noarch/") && !p.url.includes("/" + subdir + "/")) ||
    !specs.every(s => packages.some(p => p.name + "=" + p.version === s))
  )
    throw Error("Unexpected R package plan");
  const plan = { platform, managerDigest, release, packages, bytes };
  return { ...plan, planDigest: digest(canonical(plan)) };
}

// Trusted CLI only. Resolve once, then install exactly the reviewed archive URLs
// and digests. Never read a project's .condarc, run link scripts or activate a shell.
export async function prepareR(host: string, approved?: string, signal?: AbortSignal) {
  const platform = process.platform + "-" + process.arch;
  const config = targets[platform];
  if (!config) throw Error("Unsupported R platform");
  const [subdir, sha] = config;
  const suffix = subdir + (process.platform === "win32" ? ".exe" : "");
  const base = path.join(host, "toolchains", "managers");
  const plans = path.join(base, "r-plans");
  await fs.mkdir(plans, { recursive: true, mode: 0o700 });
  const exe = path.join(base, "micromamba-" + release + "-" + suffix);
  const read = async (id: string) =>
    rPlan(platform, JSON.parse(await fs.readFile(path.join(plans, hash.parse(id) + ".json"), "utf8")));
  const plan = approved === undefined ? undefined : await read(approved);
  if (plan && plan.planDigest !== approved) throw Error("Changed R package plan");
  if (
    !(await fs.lstat(exe).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    }))
  )
    await download(
      "https://github.com/mamba-org/micromamba-releases/releases/download/" + release + "/micromamba-" + suffix,
      exe,
      sha,
      signal,
    );
  if (!(await fs.lstat(exe)).isFile() || (await fileDigest(exe, signal)) !== sha)
    throw Error("Micromamba digest mismatch");
  if (process.platform !== "win32") await fs.chmod(exe, 0o700);
  const stage = await fs.mkdtemp(path.join(base, "r-stage-"));
  try {
    const prefix = path.join(stage, "env");
    const env: NodeJS.ProcessEnv = {
      HOME: stage,
      USERPROFILE: stage,
      LOCALAPPDATA: stage,
      APPDATA: stage,
      TMPDIR: stage,
      TMP: stage,
      TEMP: stage,
      PATH:
        process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:/Windows", "System32") : "/usr/bin:/bin",
    };
    if (process.platform === "win32")
      Object.assign(env, { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR });
    const args = [
      "create",
      "--root-prefix",
      path.join(stage, "root"),
      "--prefix",
      prefix,
      "--no-env",
      "--no-rc",
      "--skip-run-link-scripts",
      "--no-shortcuts",
      "--no-pyc",
      "--always-copy",
      "--yes",
      "--json",
    ];
    if (plan) {
      const file = path.join(stage, "explicit.txt");
      await fs.writeFile(file, "@EXPLICIT\n" + plan.packages.map(p => p.url + "#" + p.sha256).join("\n") + "\n", {
        flag: "wx",
      });
      args.push("--file", file);
    } else args.push("--dry-run", "--override-channels", "--channel", "conda-forge", ...specs);
    const { stdout } = await promisify(execFile)(exe, args, {
      cwd: stage,
      env,
      windowsHide: true,
      timeout: 900000,
      maxBuffer: 16 * 1024 * 1024,
      signal,
    });
    const result = JSON.parse(stdout);
    if (result.success !== true) throw Error("R preparation failed");
    if (!plan) {
      const preview = rPlan(platform, result.actions.LINK);
      const dest = path.join(plans, preview.planDigest + ".json");
      await fs
        .writeFile(dest, canonical(preview.packages), { flag: "wx", mode: 0o600 })
        .catch(async (e: NodeJS.ErrnoException) => {
          if (e.code !== "EEXIST" || (await read(preview.planDigest)).planDigest !== preview.planDigest) throw e;
        });
      return preview;
    }
    const metadata = path.join(prefix, "conda-meta");
    const found = new Map<string, string>();
    for (const file of await fs.readdir(metadata)) {
      if (!file.endsWith(".json")) continue;
      const record = item.parse(JSON.parse(await fs.readFile(path.join(metadata, file), "utf8")));
      if (found.has(record.url)) throw Error("Duplicate installed package");
      found.set(record.url, record.sha256);
    }
    if (found.size !== plan.packages.length || plan.packages.some(p => found.get(p.url) !== p.sha256))
      throw Error("Installed R packages differ from plan");
    for (const pkg of plan.packages) {
      const archive = path.join(stage, "root", "pkgs", "https", pkg.url.slice("https://".length));
      const st = await fs.lstat(archive);
      if (!st.isFile() || st.size !== pkg.size || (await fileDigest(archive, signal)) !== pkg.sha256)
        throw Error("R archive integrity failure: " + pkg.name);
    }
    signal?.throwIfAborted();
    return {
      ...(await registerNative(host, "r", prefix, undefined, undefined, true, plan.planDigest, signal)),
      planDigest: plan.planDigest,
    };
  } finally {
    await fs.rm(stage, { recursive: true, force: true, maxRetries: 5 });
  }
}
