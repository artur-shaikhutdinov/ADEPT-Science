import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { appFile, digest, normalizeSandboxGrant, type NotebookEnvironment } from "../../contracts/src/index.ts";
import { notebookRows, validateSequence } from "./python-cells.ts";
import { prepareNativeKernelSandbox } from "./sandbox.ts";
import { executeSandboxedOnce, sandboxedRunError } from "./sandbox-runner.ts";
import { fileDigest } from "./archives.ts";

type Engine = "julia" | "r";
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const schema = z.strictObject({ version: z.string().max(128), environmentDigest: hash, executableDigest: hash });
type Profile = z.infer<typeof schema>;
const windows = process.platform === "win32";
const executable = (engine: Engine) =>
  engine === "julia"
    ? windows
      ? "bin/julia.exe"
      : "bin/julia"
    : windows
      ? "lib/R/bin/x64/Rterm.exe"
      : "lib/R/bin/exec/R";
const home = (host: string, engine: Engine) => path.join(host, "toolchains", engine + "-kernel");
const bridge = (engine: Engine) =>
  fs.readFile(appFile(engine === "julia" ? "science/ijulia.jl" : "science/irkernel.R"));
export async function nativeProfile(host: string, engine: Engine) {
  const directory = home(host, engine);
  const profile = schema.parse(JSON.parse(await fs.readFile(path.join(directory, "profile.json"), "utf8")));
  const source = path.join(directory, "files");
  if ((await fileDigest(path.join(source, executable(engine)))) !== profile.executableDigest)
    throw Error("Changed kernel binary");
  const program = await bridge(engine);
  return { source, profile, program, profileDigest: digest(JSON.stringify([engine, profile, digest(program)])) };
}
export async function nativeEnvironment(host: string, engine: Engine): Promise<NotebookEnvironment> {
  const info = { engine, version: "—", packages: [engine === "julia" ? "IJulia" : "IRkernel"] };
  try {
    await fs.access(home(host, engine));
  } catch {
    return { ...info, state: "missing" };
  }
  try {
    const { profile, profileDigest } = await nativeProfile(host, engine);
    return {
      ...info,
      version: profile.version,
      profileDigest,
      executableDigest: profile.executableDigest,
      state: "installed",
    };
  } catch {
    return { ...info, state: "invalid" };
  }
}

// Hash the actual staged bytes in deterministic order. No junctions or user-provided entry points.
async function stage(from: string, to?: string, signal?: AbortSignal) {
  const sum = createHash("sha256");
  async function walk(relative: string) {
    const entries = await fs.readdir(path.join(from, relative), { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      signal?.throwIfAborted();
      const name = path.join(relative, e.name),
        out = path.join(to ?? from, name);
      if (e.isDirectory()) {
        if (to) await fs.mkdir(out);
        await walk(name);
      } else if (e.isFile()) {
        if (to) await fs.copyFile(path.join(from, name), out, fs.constants.COPYFILE_EXCL);
        sum.update(JSON.stringify([name, await fileDigest(out, signal)]));
      } else if (!windows && e.isSymbolicLink()) {
        const link = await fs.readlink(path.join(from, name));
        const dest = path.resolve(path.dirname(path.join(from, name)), link);
        if (path.isAbsolute(link) || !dest.startsWith(from + path.sep)) throw Error("External link in kernel");
        if (to) await fs.symlink(link, out);
        sum.update(JSON.stringify([name, "link", link]));
      } else throw Error("Unsupported kernel file");
    }
  }
  await walk("");
  return sum.digest("hex");
}

export async function runNativeCells(
  host: string,
  engine: Engine,
  source: string,
  profile: Profile,
  program: Buffer,
  sources: string[],
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();

  const grant = normalizeSandboxGrant({
    network: "deny",
    requireOsSandbox: true,
    requiredControls: ["net-deny", "proc-tree-kill", "fs-ro-inputs", "fs-staging-only"],
    timeoutMs: 180000,
    maxProcesses: 16,
    maxMemoryMiB: 3072,
    maxOutputBytes: 4194304,
  });
  const dir = await fs.mkdtemp(path.join(host, "kernel-"));
  try {
    const [attemptIn, attemptOut, attemptTmp] = ["in", "out", "tmp"].map(n => path.join(dir, n));
    for (const d of [attemptIn, attemptOut, attemptTmp]) await fs.mkdir(d);
    const environmentDigest = await stage(source, attemptIn, signal);
    if (environmentDigest !== profile.environmentDigest) throw Error("Environment changed");
    const jl = engine === "julia",
      entrypointLogical = jl ? "ijulia.jl" : "irkernel.R";
    await fs.writeFile(path.join(attemptIn, entrypointLogical), program, { flag: "wx" });
    await fs.writeFile(path.join(attemptIn, "cells.json"), JSON.stringify(sources), { flag: "wx" });
    const input = process.platform === "linux" ? "/work/in" : attemptIn;
    const tmp = process.platform === "linux" ? "/work/tmp" : attemptTmp;
    const env: Record<string, string> = { HOME: tmp, USERPROFILE: tmp, OPENBLAS_NUM_THREADS: "1" };
    if (jl)
      Object.assign(env, {
        HOME: input,
        USERPROFILE: input,
        JULIA_LOAD_PATH: "@" + path.delimiter + "@stdlib",
        JULIA_PROJECT: path.join(input, "project"),
        JULIA_DEPOT_PATH: tmp + path.delimiter + path.join(input, "depot"),
        JULIA_PKG_OFFLINE: "true",
        JULIA_NUM_THREADS: "2",
      });
    else {
      const rHome = path.join(input, "lib/R");
      Object.assign(env, {
        R_HOME: rHome,
        TZDIR: path.join(input, "share/zoneinfo"),
        TZ: "UTC",
        R_USER: tmp,
        R_LIBS_USER: tmp,
      });
      if (!windows)
        Object.assign(env, {
          R_SHARE_DIR: path.join(rHome, "share"),
          R_DOC_DIR: path.join(rHome, "doc"),
          R_INCLUDE_DIR: path.join(rHome, "include"),
          LD_LIBRARY_PATH: path.join(rHome, "lib") + ":" + path.join(input, "lib"),
        });
    }
    if ((await fileDigest(path.join(attemptIn, executable(engine)), signal)) !== profile.executableDigest)
      throw Error("Changed kernel");
    const spec = prepareNativeKernelSandbox(
      { entrypointLogical, scriptArgs: [], attemptDir: dir, attemptIn, attemptOut, attemptTmp, grant, extraEnv: env },
      engine,
      path.join(input, executable(engine)),
      profile.version,
    );
    signal?.throwIfAborted();
    const result = await executeSandboxedOnce(spec, grant, signal);
    const error = sandboxedRunError(result);
    if (error) throw Error(error);
    const line = result.stdout.toString().trimEnd().split("\n").at(-1);
    if (!line?.startsWith("ADEPT_ROWS=")) throw Error("Missing kernel reply");
    const rows = notebookRows.parse(JSON.parse(line.slice(11)));
    validateSequence(rows, sources);
    return {
      rows,
      environmentDigest,
      executableDigest: profile.executableDigest,
      adapterDigest: digest(program),
      sandbox: result.sandbox.driver,
      engine,
      version: profile.version,
    };
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

// Local CLI only. Validate in the same sandbox as a real run before atomically publishing the profile.
export async function registerNative(host: string, engine: Engine, root: string, project?: string, depot?: string) {
  const target = home(host, engine);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = await fs.mkdtemp(target + "-");
  try {
    const source = path.join(tmp, "files");
    const copy = async (from: string, name: string, to = name) =>
      fs.cp(path.resolve(from, name), path.join(source, to), {
        recursive: true,
        verbatimSymlinks: true,
        filter: async f => !windows || !(await fs.lstat(f)).isSymbolicLink(),
      });
    if (engine === "julia") {
      if (!project || !depot) throw Error("Expected Julia root, project and depot");
      for (const n of ["bin", "lib", "share"]) await copy(root, n);
      for (const n of ["Project.toml", "Manifest.toml"]) await copy(project, n, "project/" + n);
      for (const n of ["packages", "artifacts"]) await copy(depot, n, "depot/" + n);
    } else
      for (const n of windows ? ["lib/R", "Library/bin", "share/zoneinfo"] : ["lib", "share/zoneinfo"])
        await copy(root, n);
    const profile = {
      version: "probe",
      executableDigest: await fileDigest(path.join(source, executable(engine))),
      environmentDigest: await stage(source),
    };
    const { rows } = await runNativeCells(
      host,
      engine,
      source,
      profile,
      await bridge(engine),
      engine === "julia" ? ["string(VERSION)", "x=21", "2x"] : ["as.character(getRversion())", "x <- 21", "2*x"],
    );
    const plain = (i: number) =>
      rows[i]?.outputs.flatMap(o => ("data" in o ? [String(o.data["text/plain"])] : [])).join("");
    const version = plain(0)?.match(/\d+\.\d+\.\d+/)?.[0];
    if (!version || !plain(2)?.endsWith("42") || rows.some(r => r.status !== "ok"))
      throw Error("Kernel validation failed");
    profile.version = version;
    await fs.writeFile(path.join(tmp, "profile.json"), JSON.stringify(profile));
    await fs.rename(tmp, target);
    return nativeEnvironment(host, engine);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}
