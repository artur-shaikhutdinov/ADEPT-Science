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
const compilerSpecs: Record<string, string[]> = {
  "linux-x64": ["c-compiler", "cxx-compiler", "make"],
  "darwin-arm64": ["c-compiler", "cxx-compiler", "make"],
  "darwin-x64": ["c-compiler", "cxx-compiler", "make"],
  "win32-x64": ["m2w64-gcc", "m2-make"],
};
// An explicit conda-forge translation of CRAN pins. No renv hooks, repository
// URLs or code from the input file are evaluated or passed to the resolver.
const pin = z.strictObject({
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9.]{0,99}$/),
  version: z
    .string()
    .regex(/^[0-9]+(?:[.-][0-9]+)+$/)
    .max(64),
});
const lockSchema = z.strictObject({ sha256: hash, pins: z.array(pin).min(1).max(256) });
type Lock = z.infer<typeof lockSchema>;
export function parseRLock(bytes: Buffer): Lock {
  if (bytes.length > 1048576) throw Error("Oversized renv.lock");
  const input = z
    .object({
      R: z.object({ Version: z.literal("4.6.2") }),
      Packages: z.record(
        z.string(),
        z.object({
          Package: z.string(),
          Version: z.string(),
          Source: z.literal("Repository"),
          Repository: z.literal("CRAN"),
        }),
      ),
    })
    .parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)));
  const seen = new Set<string>();
  const pins = Object.entries(input.Packages).map(([name, p]) => {
    const id = name.toLowerCase();
    if (name !== p.Package || seen.has(id) || id === "base" || name.endsWith("."))
      throw Error("Ambiguous renv.lock package");
    seen.add(id);
    return { name, version: p.Version };
  });
  return lockSchema.parse({ sha256: digest(bytes), pins });
}
export async function readRLock(file: string) {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.size > 1048576) throw Error("Expected a regular renv.lock up to 1 MiB");
  return parseRLock(await fs.readFile(file));
}
const condaPin = (p: Lock["pins"][number]) => "r-" + p.name.toLowerCase() + "=" + p.version.replaceAll("-", "_");
export async function verifyRPins(prefix: string, lock: Lock) {
  for (const p of lockSchema.parse(lock).pins) {
    const description = await fs.readFile(path.join(prefix, "lib", "R", "library", p.name, "DESCRIPTION"), "utf8");
    if (
      /^Package:[ \t]*(\S+)[ \t]*$/m.exec(description)?.[1] !== p.name ||
      /^Version:[ \t]*(\S+)[ \t]*$/m.exec(description)?.[1] !== p.version
    )
      throw Error("Installed R package differs from renv.lock: " + p.name);
  }
}
export function rPlan(platform: string, raw: unknown, lock?: Lock, compilers = false) {
  if (lock) lock = lockSchema.parse(lock);
  const config = targets[platform];
  if (!config) throw Error("Unsupported R platform");
  const [subdir, managerDigest] = config;
  const packages = z.array(item).max(512).parse(raw);
  const names = new Set(packages.map(p => p.name));
  const bytes = packages.reduce((n, p) => n + p.size, 0);
  const required = [
    ...specs,
    ...(compilers ? (compilerSpecs[platform] ?? []) : []),
    ...(lock?.pins.map(condaPin) ?? []),
  ];
  if (
    names.size !== packages.length ||
    bytes > 4_000_000_000 ||
    packages.some(p => !p.url.includes("/noarch/") && !p.url.includes("/" + subdir + "/")) ||
    !required.every(s =>
      s.includes("=") ? packages.some(p => p.name + "=" + p.version === s) : packages.some(p => p.name === s),
    )
  )
    throw Error("Unexpected R package plan");
  const plan = {
    platform,
    managerDigest,
    release,
    packages,
    bytes,
    ...(lock ? { lock } : {}),
    ...(compilers ? { compilers: true as const } : {}),
  };
  return { ...plan, planDigest: digest(canonical(plan)) };
}

export function rResolvePlan(platform: string, lock?: Lock, compilers = false) {
  if (lock) lock = lockSchema.parse(lock);
  const config = targets[platform];
  if (!config) throw Error("Unsupported R platform");
  const [subdir, managerDigest] = config;
  const suffix = subdir + (platform.startsWith("win32-") ? ".exe" : "");
  const managerUrl =
    "https://github.com/mamba-org/micromamba-releases/releases/download/" + release + "/micromamba-" + suffix;
  const channel = "https://conda.anaconda.org/conda-forge";
  const requested = [
    ...new Set([...specs, ...(compilers ? (compilerSpecs[platform] ?? []) : []), ...(lock?.pins.map(condaPin) ?? [])]),
  ];
  const spec = {
    platform,
    release,
    managerUrl,
    managerDigest,
    channel,
    specs: requested,
    ...(lock ? { lock } : {}),
    ...(compilers ? { compilers: true as const } : {}),
  };
  return { ...spec, planDigest: digest(canonical(spec)) };
}

// Trusted local commands only. Require explicit consent before downloading micromamba
// or querying conda-forge. Resolve once, verify every archive SHA-256 before extraction,
// and install offline. Never read a project's .condarc, run link scripts or activate a shell.
export async function prepareR(
  host: string,
  approved?: string,
  signal?: AbortSignal,
  lock?: Lock,
  resolveConsent?: string,
  compilers = false,
) {
  if (lock) {
    lock = lockSchema.parse(lock);
    if (approved) throw Error("Install uses the reviewed plan only");
  }
  const platform = process.platform + "-" + process.arch;
  const config = targets[platform];
  if (!config) throw Error("Unsupported R platform");
  if (approved === undefined) {
    const resolvePlan = rResolvePlan(platform, lock, compilers);
    if (resolveConsent === undefined) return { ...resolvePlan, resolveOnly: true as const };
    if (resolveConsent !== resolvePlan.planDigest) throw Error("Changed R resolution plan");
  }
  const [subdir, sha] = config;
  const suffix = subdir + (process.platform === "win32" ? ".exe" : "");
  const base = path.join(host, "toolchains", "managers");
  const plans = path.join(base, "r-plans");
  await fs.mkdir(plans, { recursive: true, mode: 0o700 });
  const exe = path.join(base, "micromamba-" + release + "-" + suffix);
  const read = async (id: string) => {
    const raw = JSON.parse(await fs.readFile(path.join(plans, hash.parse(id) + ".json"), "utf8"));
    return Array.isArray(raw)
      ? rPlan(platform, raw)
      : rPlan(platform, raw.packages, raw.lock ? lockSchema.parse(raw.lock) : undefined, raw.compilers === true);
  };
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
      // Pre-download and verify every archive SHA-256 and byte length before micromamba extracts anything.
      for (const pkg of plan.packages) {
        signal?.throwIfAborted();
        const archive = path.join(stage, "root", "pkgs", "https", pkg.url.slice("https://".length));
        await fs.mkdir(path.dirname(archive), { recursive: true, mode: 0o700 });
        await download(pkg.url, archive, pkg.sha256, signal);
        const st = await fs.lstat(archive);
        if (!st.isFile() || st.size !== pkg.size) throw Error("R archive size mismatch: " + pkg.name);
      }
      const file = path.join(stage, "explicit.txt");
      await fs.writeFile(file, "@EXPLICIT\n" + plan.packages.map(p => p.url + "#" + p.sha256).join("\n") + "\n", {
        flag: "wx",
      });
      args.push("--offline", "--file", file);
    } else
      args.push(
        "--dry-run",
        "--override-channels",
        "--channel",
        "conda-forge",
        ...new Set([
          ...specs,
          ...(compilers ? (compilerSpecs[platform] ?? []) : []),
          ...(lock?.pins.map(condaPin) ?? []),
        ]),
      );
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
      const preview = rPlan(platform, result.actions.LINK, lock, compilers);
      const dest = path.join(plans, preview.planDigest + ".json");
      await fs
        .writeFile(
          dest,
          canonical(
            lock || compilers
              ? { packages: preview.packages, ...(lock ? { lock } : {}), ...(compilers ? { compilers: true } : {}) }
              : preview.packages,
          ),
          {
            flag: "wx",
            mode: 0o600,
          },
        )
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
    if (plan.lock) await verifyRPins(prefix, plan.lock);
    signal?.throwIfAborted();
    return {
      ...(await registerNative(host, "r", prefix, undefined, undefined, true, plan.planDigest, signal)),
      planDigest: plan.planDigest,
    };
  } finally {
    await fs.rm(stage, { recursive: true, force: true, maxRetries: 5 });
  }
}
