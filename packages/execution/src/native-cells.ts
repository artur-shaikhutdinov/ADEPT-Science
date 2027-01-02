import type { KernelProgress } from "../../contracts/src/notebook.ts";
import type { LiveKernel } from "./live-kernel.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { appFile, digest, normalizeSandboxGrant, type NotebookEnvironment } from "../../contracts/src/index.ts";
import { isInside } from "./inside.ts";
import { checkedRows, KernelFault } from "./python-cells.ts";
import { prepareNativeKernelSandbox } from "./sandbox.ts";
import { executeSandboxedOnce } from "./sandbox-runner.ts";
import { fileDigest } from "./archives.ts";

type Engine = "julia" | "r";
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const schema = z.strictObject({
  version: z.string().max(128),
  environmentDigest: hash,
  executableDigest: hash,
  planDigest: hash.optional(),
});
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
async function readNormalizedLf(filePath: string) {
  return Buffer.from((await fs.readFile(filePath, "utf8")).replaceAll("\r\n", "\n"), "utf8");
}
async function bridge(engine: Engine) {
  const entry = await readNormalizedLf(appFile(engine === "julia" ? "science/ijulia.jl" : "science/irkernel.R"));
  const site = windows && engine === "r" ? await readNormalizedLf(appFile("science/r-appcontainer.R")) : undefined;
  return { entry, site };
}
type NativeBridge = Awaited<ReturnType<typeof bridge>>;
const bridgeDigest = ({ entry, site }: NativeBridge) =>
  site ? digest(JSON.stringify([digest(entry), digest(site)])) : digest(entry);
const versionId = z.union([z.uuid(), z.literal("initial")]);
async function activeId(root: string) {
  try {
    return versionId.parse((await fs.readFile(path.join(root, "active"), "utf8")).trim());
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return "initial";
  }
}
function location(root: string, id: string) {
  return id === "initial" ? root : path.join(root, "versions", versionId.parse(id));
}
export async function nativeProfile(host: string, engine: Engine, selected?: string) {
  const root = home(host, engine);
  const directory = location(root, selected ?? (await activeId(root)));
  const profile = schema.parse(JSON.parse(await fs.readFile(path.join(directory, "profile.json"), "utf8")));
  const source = path.join(directory, "files");
  if ((await fileDigest(path.join(source, executable(engine)))) !== profile.executableDigest)
    throw Error("Changed kernel binary");
  const program = await bridge(engine);
  return { source, profile, program, profileDigest: digest(JSON.stringify([engine, profile, bridgeDigest(program)])) };
}
export async function nativeProfileByDigest(host: string, engine: Engine, expectedDigest: string) {
  const active = await nativeProfile(host, engine);
  if (active.profileDigest === expectedDigest) return active;
  for (const v of await nativeVersions(host, engine)) {
    if ("profileDigest" in v && v.profileDigest === expectedDigest) {
      return await nativeProfile(host, engine, v.id);
    }
  }
  return active;
}
// Only expose constrained package names and versions, never full lockfiles or local paths.
export async function packageInventory(source: string, engine: Engine) {
  const items: string[] = [];
  const add = (name: string, version?: string) => {
    if (!/^[A-Za-z][A-Za-z0-9._]{0,127}$/.test(name)) return;
    items.push(version && /^[0-9][A-Za-z0-9.+_-]{0,63}$/.test(version) ? name + " " + version : name);
  };
  const read = async (file: string) => {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw Error("Invalid package metadata");
    return fs.readFile(file, "utf8");
  };
  if (engine === "julia") {
    const text = await read(path.join(source, "project", "Manifest.toml"));
    for (const section of text.split(/^\[\[deps\./m).slice(1)) {
      const name = section.match(/^([A-Za-z0-9_]+)\]\]/)?.[1];
      if (name) add(name, section.match(/^version\s*=\s*"([^"]+)"/m)?.[1]);
    }
  } else {
    const lib = path.join(source, "lib/R/library");
    for (const entry of await fs.readdir(lib, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const text = await read(path.join(lib, entry.name, "DESCRIPTION"));
      if (text.match(/^Package:[ \t]*([^\s]+)/m)?.[1] === entry.name)
        add(entry.name, text.match(/^Version:[ \t]*([^\s]+)/m)?.[1]);
    }
  }
  return items.sort();
}
export async function nativeEnvironment(host: string, engine: Engine): Promise<NotebookEnvironment> {
  const info = { engine, version: "—", packages: [engine === "julia" ? "IJulia" : "IRkernel"] };
  try {
    await fs.access(home(host, engine));
  } catch {
    return { ...info, state: "missing" };
  }
  try {
    const entries = await fs.readdir(home(host, engine));
    if (entries.includes("versions") && !entries.includes("active") && !entries.includes("profile.json"))
      return { ...info, state: "missing" };
    const { profile, profileDigest, source } = await nativeProfile(host, engine);
    return {
      ...info,
      version: profile.version,
      packages: await packageInventory(source, engine),
      ...(profile.planDigest ? { planDigest: profile.planDigest } : {}),
      profileDigest,
      executableDigest: profile.executableDigest,
      state: "installed",
    };
  } catch {
    return { ...info, state: "invalid" };
  }
}

async function assertSymlinkContained(rootReal: string, entryPath: string) {
  let cur = entryPath;
  for (let hop = 0; hop < 16; hop++) {
    const link = await fs.readlink(cur);
    if (path.isAbsolute(link)) throw Error("External link in kernel");
    const parentReal = await fs.realpath(path.dirname(cur));
    if (parentReal !== rootReal && !isInside(rootReal, parentReal)) throw Error("External link in kernel");
    const next = path.resolve(parentReal, link);
    if (next !== rootReal && !isInside(rootReal, next)) throw Error("External link in kernel");
    let st;
    try {
      st = await fs.lstat(next);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        // Dangling relative symlink (common in conda-forge R trees): verify deepest existing ancestor stays inside rootReal.
        let anc = path.dirname(next);
        while (anc !== rootReal && isInside(rootReal, anc)) {
          try {
            const ancReal = await fs.realpath(anc);
            if (ancReal !== rootReal && !isInside(rootReal, ancReal)) throw Error("External link in kernel");
            return;
          } catch (ae) {
            if ((ae as NodeJS.ErrnoException).code !== "ENOENT") throw ae;
            const up = path.dirname(anc);
            if (up === anc) break;
            anc = up;
          }
        }
        return;
      }
      throw e;
    }
    if (!st.isSymbolicLink()) {
      const targetReal = await fs.realpath(next);
      if (targetReal !== rootReal && !isInside(rootReal, targetReal)) throw Error("External link in kernel");
      return;
    }
    cur = next;
  }
  throw Error("External link in kernel");
}

// Hash the actual staged bytes in deterministic order. No junctions or user-provided entry points.
export async function stageKernelTree(
  from: string,
  to?: string,
  signal?: AbortSignal,
  progress?: (p: KernelProgress) => void,
) {
  let files = 0;
  const sum = createHash("sha256");
  const rootReal = await fs.realpath(from);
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
        progress?.({ phase: "staging", files: ++files });
      } else if (!windows && e.isSymbolicLink()) {
        const entryPath = path.join(from, name);
        const link = await fs.readlink(entryPath);
        const dest = path.resolve(path.dirname(entryPath), link);
        if (path.isAbsolute(link) || !dest.startsWith(from + path.sep)) throw Error("External link in kernel");
        await assertSymlinkContained(rootReal, entryPath);
        if (to) await fs.symlink(link, out);
        sum.update(JSON.stringify([name, "link", link]));
      } else throw Error("Unsupported kernel file");
    }
  }
  await walk("");
  return sum.digest("hex");
}
const stage = stageKernelTree;

export async function runNativeCells(
  host: string,
  engine: Engine,
  source: string,
  profile: Profile,
  program: NativeBridge,
  sources: string[],
  signal?: AbortSignal,
  diagnoseControl = false,
  live?: LiveKernel,
  collectBuild?: (tmp: string) => Promise<void>,
  progress?: (p: KernelProgress) => void,
  nativeBuild?: { cc: string; cxx?: string; make: string },
) {
  signal?.throwIfAborted();

  const grant = normalizeSandboxGrant({
    network: "deny",
    requireOsSandbox: true,
    requiredControls: ["net-deny", "proc-tree-kill", "fs-ro-inputs", "fs-staging-only"],
    timeoutMs: 180000,
    maxProcesses: nativeBuild ? 64 : 16,
    maxMemoryMiB: 3072,
    maxOutputBytes: 4194304,
  });
  const dir = await fs.mkdtemp(path.join(host, "kernel-"));
  try {
    const [attemptIn, attemptOut, attemptTmp] = ["in", "out", "tmp"].map(n => path.join(dir, n));
    for (const d of [attemptIn, attemptOut, attemptTmp]) await fs.mkdir(d);
    const environmentDigest = await stage(source, attemptIn, signal, progress);
    if (environmentDigest !== profile.environmentDigest) throw new KernelFault("kernelProfile", "Environment changed");
    const jl = engine === "julia",
      entrypointLogical = jl ? "ijulia.jl" : "irkernel.R";
    await fs.writeFile(path.join(attemptIn, entrypointLogical), program.entry, { flag: "wx" });
    if (program.site) await fs.writeFile(path.join(attemptIn, "adept.Rprofile"), program.site, { flag: "wx" });
    await fs.writeFile(path.join(attemptIn, "cells.json"), JSON.stringify(sources), { flag: "wx" });
    const input = process.platform === "linux" ? "/work/in" : attemptIn;
    const tmp = process.platform === "linux" ? "/work/tmp" : attemptTmp;
    const frameNonce = randomBytes(16).toString("hex");
    const env: Record<string, string> = {
      HOME: tmp,
      USERPROFILE: tmp,
      OPENBLAS_NUM_THREADS: "1",
      ADEPT_FRAME_NONCE: frameNonce,
    };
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
      if (collectBuild && !windows) {
        // Lazy loading spawns R.home("bin")/R. Conda bakes the install
        // prefix into that launcher. Replace only the private build copy.
        const launcher = path.join(attemptIn, "lib/R/bin/R");
        if (!(await fs.lstat(launcher)).isFile()) throw Error("Expected R shell launcher");
        await fs.unlink(launcher);
        await fs.writeFile(
          launcher,
          ["#!/bin/sh", 'export DYLD_LIBRARY_PATH="$LD_LIBRARY_PATH"', 'exec "$R_HOME/bin/exec/R" "$@"', ""].join("\n"),
          { flag: "wx", mode: 0o755 },
        );
      }
      Object.assign(env, {
        R_HOME: rHome,
        LANGUAGE: "en",
        // Windows R rejects spaces in R_TempDir. The process always starts in the sibling out directory.
        TMPDIR: windows && tmp.includes(" ") ? "../tmp" : tmp,
        TZDIR: path.join(input, "share/zoneinfo"),
        TZ: "UTC",
        R_USER: tmp,
        R_LIBS_USER: "NULL",
        ...(windows
          ? { R_DEFAULT_PACKAGES: "NULL", R_ENABLE_JIT: "0", R_PROFILE: path.join(input, "adept.Rprofile") }
          : {}),
      });
      if (collectBuild && nativeBuild) {
        const ccPath = path.join(input, nativeBuild.cc);
        const cxxPath = nativeBuild.cxx ? path.join(input, nativeBuild.cxx) : ccPath;
        const makePath = path.join(input, nativeBuild.make);
        const makevars = [
          "CC = " + ccPath,
          "CXX = " + cxxPath,
          "SHLIB_LD = " + ccPath,
          "SHLIB_CXXLD = " + cxxPath,
          "MAKE = " + makePath,
          "PKG_CPPFLAGS = -I" + path.join(rHome, "include"),
          "",
        ].join("\n");
        await fs.writeFile(path.join(attemptIn, "adept.Makevars"), makevars, { flag: "wx" });
        const compilerBins = windows
          ? [
              path.join(input, "Library/mingw-w64/bin"),
              path.join(input, "Library/ucrt64/bin"),
              path.join(input, "Library/usr/bin"),
              path.join(input, "bin"),
            ]
          : [path.join(input, "bin")];
        Object.assign(env, {
          R_MAKEVARS_USER: path.join(input, "adept.Makevars"),
          CC: ccPath,
          CXX: cxxPath,
          MAKE: makePath,
          PATH: compilerBins.join(path.delimiter) + (windows ? "" : ":/usr/bin:/bin"),
        });
      }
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
    if (!jl && process.platform === "darwin") {
      if (tmp.includes(" ")) spec.env.TMPDIR = "../tmp";
      // sandbox-exec strips inherited DYLD variables. Set the search path after entering
      // the sandbox so relocated conda libraries resolve against the verified snapshot.
      if (
        spec.command !== "/usr/bin/sandbox-exec" ||
        spec.args[2] !== path.join(input, executable(engine)) ||
        input.includes(":")
      )
        throw new KernelFault("kernelProfile", "Invalid staged R command or library path");
      spec.args.splice(2, 0, "/usr/bin/env", "DYLD_LIBRARY_PATH=" + env.LD_LIBRARY_PATH);
    }
    signal?.throwIfAborted();
    await live?.attach(attemptIn, frameNonce);
    progress?.({ phase: "executing" });
    const result = await executeSandboxedOnce(
      spec,
      grant,
      signal,
      live?.chunk,
      live
        ? {
            liveMode: true,
            onResetTimer: reset => {
              live.onActivity = reset;
            },
          }
        : undefined,
    );
    if (diagnoseControl && result.exitCode !== 0 && process.env.GITHUB_ACTIONS === "true") {
      const detail = result.stderr.toString("utf8").replaceAll(dir, "<stage>").replaceAll(host, "<host>").slice(-1600);
      console.error("Native setup diagnostic", engine, JSON.stringify(detail));
    }
    const framePrefix = "ADEPT_ROWS_" + frameNonce + "=";
    const line = result.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .findLast(l => l.startsWith(framePrefix));
    const rows = checkedRows(result, line ? line.slice(framePrefix.length) : "", sources);
    if (collectBuild && rows.length === sources.length && rows.every(r => r.status === "ok"))
      await collectBuild(attemptTmp);
    return {
      rows,
      environmentDigest,
      executableDigest: profile.executableDigest,
      adapterDigest: bridgeDigest(program),
      sandbox: result.sandbox.driver,
      engine,
      version: profile.version,
    };
  } finally {
    progress?.({ phase: "cleaning" });
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function control(host: string, engine: Engine, source: string, profile: Profile, signal?: AbortSignal) {
  await packageInventory(source, engine);
  const { rows } = await runNativeCells(
    host,
    engine,
    source,
    profile,
    await bridge(engine),
    engine === "julia" ? ["string(VERSION)", "x=21", "2x"] : ["as.character(getRversion())", "x <- 21", "2*x"],
    signal,
    true,
  );
  const plain = (i: number) =>
    rows[i]?.outputs.flatMap(o => ("data" in o ? [String(o.data["text/plain"])] : [])).join("");
  const version = plain(0)?.match(/\d+\.\d+\.\d+/)?.[0];
  if (!version || !plain(2)?.endsWith("42") || rows.some(r => r.status !== "ok"))
    throw Error("Kernel validation failed");
  return version;
}
async function activate(root: string, id: string) {
  const file = path.join(root, "active-" + randomUUID());
  try {
    await fs.writeFile(file, versionId.parse(id), { flag: "wx", flush: true });
    await fs.rename(file, path.join(root, "active"));
  } finally {
    await fs.rm(file, { force: true });
  }
}
export async function nativeVersions(host: string, engine: Engine) {
  const root = home(host, engine);
  const current = await activeId(root);
  const ids = await fs.readdir(path.join(root, "versions")).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return [] as string[];
  });
  if (
    (
      await fs.readdir(root).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
        return [] as string[];
      })
    ).includes("profile.json")
  )
    ids.unshift("initial");
  return Promise.all(
    ids
      .filter(id => versionId.safeParse(id).success)
      .map(async id => {
        try {
          const { profile, profileDigest } = await nativeProfile(host, engine, id);
          return {
            id,
            active: id === current,
            version: profile.version,
            profileDigest,
            planDigest: profile.planDigest,
          };
        } catch {
          return { id, active: id === current, state: "invalid" };
        }
      }),
  );
}
// Inspect staged profiles without executing them. Activation always repeats the sandboxed control.
export async function nativeDiff(host: string, engine: Engine, id: string, signal?: AbortSignal) {
  const root = home(host, engine);
  const current = await activeId(root);
  async function describe(selected: string) {
    const { source, profile, profileDigest } = await nativeProfile(host, engine, selected);
    if ((await stage(source, undefined, signal)) !== profile.environmentDigest) throw Error("Environment changed");
    const packages = await packageInventory(source, engine);
    return { id: selected, version: profile.version, profileDigest, packages };
  }
  const target = await describe(versionId.parse(id));
  const previous =
    current === "initial" && !(await fs.readdir(root)).includes("profile.json")
      ? null
      : current === id
        ? target
        : await describe(current);
  if (current !== (await activeId(root))) throw Error("Active environment changed during comparison");
  const before = new Set(previous?.packages),
    after = new Set(target.packages);
  return {
    engine,
    previous,
    target,
    removed: [...before].filter(p => !after.has(p)),
    added: [...after].filter(p => !before.has(p)),
  };
}

export async function restoreNative(
  host: string,
  engine: Engine,
  id: string,
  signal?: AbortSignal,
  check?: () => Promise<void>,
) {
  const { source, profile } = await nativeProfile(host, engine, versionId.parse(id));
  if ((await control(host, engine, source, profile, signal)) !== profile.version) throw Error("Kernel version changed");
  await check?.();
  signal?.throwIfAborted();
  await activate(home(host, engine), id);
  return nativeEnvironment(host, engine);
}

// Local CLI only. Validate in the same sandbox as a real run before atomically publishing the profile.
export async function registerNative(
  host: string,
  engine: Engine,
  root: string,
  project?: string,
  depot?: string,
  stageOnly = false,
  planDigest?: string,
  signal?: AbortSignal,
  extra?: { baseDigest: string; packageName: string; directory: string; receipt: object },
) {
  signal?.throwIfAborted();
  const target = home(host, engine);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = await fs.mkdtemp(target + "-");
  try {
    const source = path.join(tmp, "files");
    const copy = async (from: string, name: string, to = name) =>
      fs.cp(path.resolve(from, name), path.join(source, to), {
        recursive: true,
        verbatimSymlinks: true,
        filter: async f => {
          signal?.throwIfAborted();
          return !windows || !(await fs.lstat(f)).isSymbolicLink();
        },
      });
    if (engine === "julia") {
      if (!project || !depot) throw Error("Expected Julia root, project and depot");
      for (const n of ["bin", "lib", "share"]) await copy(root, n);
      for (const n of ["Project.toml", "Manifest.toml"]) await copy(project, n, "project/" + n);
      for (const n of ["packages", "artifacts"]) await copy(depot, n, "depot/" + n);
    } else
      for (const n of windows ? ["lib/R", "Library/bin", "share/zoneinfo"] : ["lib", "share/zoneinfo"])
        await copy(root, n);
    if (extra) {
      if (
        engine !== "r" ||
        !/^[A-Za-z][A-Za-z0-9.]*$/.test(extra.packageName) ||
        (await stage(source, undefined, signal)) !== extra.baseDigest
      )
        throw Error("R base environment changed");
      const library = path.join(source, "lib/R/library", extra.packageName);
      await fs.mkdir(library);
      await stage(extra.directory, library, signal);
      await fs.writeFile(path.join(tmp, "build.json"), JSON.stringify(extra.receipt), { flag: "wx" });
    }
    const profile = {
      version: "probe",
      ...(planDigest ? { planDigest: hash.parse(planDigest) } : {}),
      executableDigest: await fileDigest(path.join(source, executable(engine)), signal),
      environmentDigest: await stage(source, undefined, signal),
    };
    const version = await control(host, engine, source, profile, signal);
    profile.version = version;
    await fs.writeFile(path.join(tmp, "profile.json"), JSON.stringify(profile));
    const id = randomUUID();
    await fs.mkdir(path.join(target, "versions"), { recursive: true });
    signal?.throwIfAborted();
    await fs.rename(tmp, location(target, id));
    if (stageOnly) return { engine, id, version, staged: true };
    await activate(target, id);
    return nativeEnvironment(host, engine);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}
