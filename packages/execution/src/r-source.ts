import fs from "node:fs/promises";
import path from "node:path";
import { digest, canonical, ServiceError } from "../../contracts/src/index.ts";
import { fileDigest } from "./archives.ts";
import { nativeProfile, runNativeCells, registerNative } from "./native-cells.ts";

const INSTALLED_TOP_DIRS = new Set(["R", "Meta", "help", "html", "data", "doc"]);
const INSTALLED_ROOT_FILE = /^(DESCRIPTION|NAMESPACE|INDEX|MD5|CITATION|LICENSE(\.md)?|NEWS(\.md)?|README(\.md)?)$/;
const FORBIDDEN_BINARY_EXT = /\.(?:so|dll|dylib|exe|bat|cmd|sh|o|a|obj|lib|pyd|wasm)(?:\.\d+)*$/i;
const NATIVE_SRC_FILE = /^(?:[a-zA-Z0-9_.+-]+\.(?:c|cc|cpp|cxx|h|hpp|hh|f|f90|f95)|Makevars(?:\.(?:win|ucrt))?)$/i;
const NATIVE_FORBIDDEN_OUTPUT_EXT = /\.(?:exe|bat|cmd|sh|o|a|obj|lib|pyd|wasm)(?:\.\d+)*$/i;

export type RCompilerProfile = {
  name: string;
  cc: string;
  cxx?: string;
  make: string;
  ccSha256: string;
  makeSha256: string;
};

async function firstExistingFile(root: string, candidates: readonly string[]): Promise<string | undefined> {
  for (const rel of candidates) {
    const full = path.join(root, rel);
    const st = await fs.lstat(full).catch(() => null);
    if (st && (st.isFile() || (process.platform !== "win32" && st.isSymbolicLink()))) {
      const real = await fs.realpath(full).catch(() => null);
      const rootReal = await fs.realpath(root).catch(() => null);
      if (real && rootReal && (real === rootReal || real.startsWith(rootReal + path.sep))) {
        const realStat = await fs.stat(real).catch(() => null);
        if (realStat?.isFile()) return rel;
      }
    }
  }
  return undefined;
}

// Inspect strictly inside the staged R profile directory; never trust host system PATH compilers.
export async function detectRCompilerProfile(source: string, signal?: AbortSignal): Promise<RCompilerProfile | null> {
  const ccCandidates =
    process.platform === "win32"
      ? ["Library/mingw-w64/bin/gcc.exe", "Library/ucrt64/bin/gcc.exe", "bin/gcc.exe"]
      : process.platform === "darwin"
        ? ["bin/arm64-apple-darwin20.0.0-clang", "bin/x86_64-apple-darwin13.4.0-clang", "bin/clang", "bin/cc"]
        : ["bin/x86_64-conda-linux-gnu-cc", "bin/x86_64-conda-linux-gnu-gcc", "bin/gcc", "bin/cc"];
  const cxxCandidates =
    process.platform === "win32"
      ? ["Library/mingw-w64/bin/g++.exe", "Library/ucrt64/bin/g++.exe", "bin/g++.exe"]
      : process.platform === "darwin"
        ? ["bin/arm64-apple-darwin20.0.0-clang++", "bin/x86_64-apple-darwin13.4.0-clang++", "bin/clang++", "bin/c++"]
        : ["bin/x86_64-conda-linux-gnu-c++", "bin/x86_64-conda-linux-gnu-g++", "bin/g++", "bin/c++"];
  const makeCandidates =
    process.platform === "win32"
      ? ["Library/usr/bin/make.exe", "Library/mingw-w64/bin/mingw32-make.exe", "bin/make.exe"]
      : ["bin/make"];
  const cc = await firstExistingFile(source, ccCandidates);
  const make = await firstExistingFile(source, makeCandidates);
  if (!cc || !make) return null;
  const cxx = await firstExistingFile(source, cxxCandidates);
  const ccSha256 = await fileDigest(path.join(source, cc), signal);
  const makeSha256 = await fileDigest(path.join(source, make), signal);
  return { name: path.basename(cc), cc, ...(cxx ? { cxx } : {}), make, ccSha256, makeSha256 };
}

// Keep build input and installed files bounded. Pure-R mode forbids all native
// binaries; managed native mode permits strictly allowlisted C/C++/Fortran
// sources (no configure/cleanup scripts) and strictly the package's own shared library.
export async function collectRSourceFiles(
  root: string,
  signal?: AbortSignal,
  copy?: string,
  mode: "pure" | "native" = "pure",
  expectedPkgName?: string,
) {
  const inventory: { file: string; sha256: string }[] = [];
  const input: string[] = [];
  const dirs = new Set<string>();
  let description = "",
    remaining = copy ? 32 * 1024 * 1024 : mode === "native" ? 4 * 1024 * 1024 : 1024 * 1024,
    entries = 0;
  const allowedInputTopDirs = mode === "native" ? ["R", "man", "data", "src", "inst"] : ["R", "man", "data"];
  const allowedOutputTopDirs = mode === "native" ? new Set([...INSTALLED_TOP_DIRS, "libs"]) : INSTALLED_TOP_DIRS;
  async function visit(relative: string) {
    const directory = path.join(root, relative);
    if (!(await fs.lstat(directory)).isDirectory()) throw Error("Expected regular R package directory");
    for (const name of (await fs.readdir(directory)).sort()) {
      signal?.throwIfAborted();
      if (
        ++entries > 1024 ||
        !/^[a-zA-Z0-9_.+-]{1,120}$/.test(name) ||
        name.endsWith(".") ||
        /^(con|nul|prn|aux|com\d|lpt\d)(\.|$)/i.test(name)
      )
        throw Error("Unsupported R package path");
      const file = path.posix.join(relative, name);
      const source = path.join(root, file);
      const stat = await fs.lstat(source);
      if (stat.isDirectory()) {
        if (!copy && !relative && !allowedInputTopDirs.includes(name))
          throw Error(
            mode === "native"
              ? "Unsupported native R source directory: " + name
              : "Only pure R sources with R, man and data directories are supported",
          );
        if (!copy && relative && mode === "pure")
          throw Error("Only pure R sources with R, man and data directories are supported");
        if (copy && !relative && !allowedOutputTopDirs.has(name))
          throw Error("Unsupported installed R package directory: " + name);
        if (copy) await fs.mkdir(path.join(copy, file));
        else dirs.add(file);
        await visit(file);
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > remaining) throw Error("Unsafe or oversized package file");
      if (!copy && !relative && !/^(DESCRIPTION|NAMESPACE|LICENSE(\.md)?|NEWS(\.md)?|README(\.md)?)$/.test(name))
        throw Error("Unsupported package root file");
      if (!copy && (relative === "src" || relative.startsWith("src/"))) {
        if (!NATIVE_SRC_FILE.test(name)) throw Error("Unsupported native R source file: " + file);
      }
      if (!copy && FORBIDDEN_BINARY_EXT.test(name)) throw Error("Binary or script file forbidden in R source: " + file);
      if (copy && !relative && !INSTALLED_ROOT_FILE.test(name))
        throw Error("Unsupported installed R package root file: " + name);
      if (copy) {
        if (mode === "pure") {
          if (FORBIDDEN_BINARY_EXT.test(name))
            throw Error("Native binary file forbidden in pure R package output: " + file);
        } else {
          if (NATIVE_FORBIDDEN_OUTPUT_EXT.test(name))
            throw Error("Forbidden executable or object file in native R output: " + file);
          const inLibs = relative === "libs" || relative === "libs/x64";
          if (/\.(?:so|dll|dylib)$/i.test(name)) {
            const expectedBase = expectedPkgName?.toLowerCase();
            const okLib =
              inLibs &&
              expectedBase !== undefined &&
              (name.toLowerCase() === expectedBase + ".so" ||
                name.toLowerCase() === expectedBase + ".dll" ||
                name.toLowerCase() === expectedBase + ".dylib");
            if (!okLib) throw Error("Unexpected shared library in native R package output: " + file);
          } else if (inLibs && name !== "symbols.rds") {
            throw Error("Unexpected file in native R libs directory: " + file);
          }
        }
      }
      const bytes = await fs.readFile(source);
      if ((remaining -= bytes.length) < 0) throw Error("Package too large");
      inventory.push({ file, sha256: digest(bytes) });
      if (file === "DESCRIPTION") description = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (copy) await fs.writeFile(path.join(copy, file), bytes, { flag: "wx" });
      else
        input.push('writeBin(jsonlite::base64_dec("' + bytes.toString("base64") + '"),file.path(src,"' + file + '"))');
    }
  }
  await visit("");
  const name = description.match(/^Package:[ \t]*([A-Za-z][A-Za-z0-9.]{0,100})[ \t]*$/m)?.[1];
  const version = description.match(/^Version:[ \t]*(\d+(?:[.-]\d+)+)[ \t]*$/m)?.[1];
  if (!name || name.endsWith(".") || !version || !inventory.some(i => i.file === "NAMESPACE"))
    throw Error("Invalid R package metadata");
  return { name, version, inventory, input, dirs: [...dirs].sort() };
}

export async function collectPureRFiles(root: string, signal?: AbortSignal, copy?: string) {
  return await collectRSourceFiles(root, signal, copy, "pure");
}

export async function prepareRSource(host: string, root: string, approved?: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { source, profile, program, profileDigest } = await nativeProfile(host, "r");
  const rootEntries = await fs.readdir(root).catch(() => [] as string[]);
  const mode: "pure" | "native" = rootEntries.includes("src") ? "native" : "pure";
  let compilerInfo: RCompilerProfile | null = null;
  if (mode === "native") {
    compilerInfo = await detectRCompilerProfile(source, signal);
    if (!compilerInfo) {
      throw new ServiceError(
        "INVALID_REQUEST",
        "Native R package requires a verified C/C++ compiler toolchain in the active R profile (missing C compiler or make). Prepare an R environment with compilers enabled, or install a prebuilt conda-forge package.",
      );
    }
  }
  const { name, version, inventory, input, dirs } = await collectRSourceFiles(root, signal, undefined, mode);
  const existing = await fs.readdir(path.join(source, "lib/R/library"));
  if (existing.some(n => n.toLowerCase() === name.toLowerCase()))
    throw Error("Package already installed in base profile");
  const plan = {
    name,
    version,
    mode,
    inventory,
    sourceDigest: digest(canonical(inventory)),
    profileDigest,
    tool: "R CMD INSTALL",
    runtime: profile.version,
    network: false,
    compiler: compilerInfo ? compilerInfo.name + " (" + compilerInfo.ccSha256.slice(0, 12) + ")" : "pure R only",
    ...(compilerInfo
      ? {
          compilerProfile: {
            cc: compilerInfo.cc,
            make: compilerInfo.make,
            ccSha256: compilerInfo.ccSha256,
            makeSha256: compilerInfo.makeSha256,
          },
        }
      : {}),
  };
  const planDigest = digest(canonical(plan));
  if (approved === undefined) return { ...plan, planDigest };
  if (approved !== planDigest) throw Error("R source or environment changed. Review the build plan again.");
  const stage = await fs.mkdtemp(path.join(host, "package-"));
  try {
    const mkdirs = [...new Set(["R", "man", "data", ...dirs])];
    const script = [
      'src <- file.path(tempdir(),"' + name + '")',
      'lib <- file.path(dirname(tempdir()),"installed")',
      "stopifnot(dir.create(src),dir.create(lib))",
      ...mkdirs.map(d => "dir.create(file.path(src," + JSON.stringify(d) + "),recursive=TRUE,showWarnings=FALSE)"),
      ...input,
      'cmd <- if (.Platform$OS.type=="windows") file.path(R.home("bin"),"Rcmd.exe") else file.path(R.home("bin"),"exec","R")',
      // Match R's bin/INSTALL argument delimiter. The relocated Unix shell
      // launcher can point outside the sandbox, so invoke the staged binary.
      'opts <- c("--no-byte-compile","--no-multiarch",paste0("--library=",lib),src)',
      'args <- if (.Platform$OS.type=="windows") c("INSTALL",shQuote(opts)) else c("--vanilla","--no-echo","-e",shQuote("tools:::.install_packages()"),"--args",shQuote(paste0("nextArg",c("--no-staged-install","--no-test-load",opts),collapse="")))',
      "log <- system2(cmd,args,stdout=TRUE,stderr=TRUE)",
      'if (!is.null(attr(log,"status"))) stop(paste(log,collapse="\\n"))',
      'cat(tail(log,12),sep="\\n")',
    ].join("\n");
    let outputDigest: string | undefined;
    const result = await runNativeCells(
      host,
      "r",
      source,
      profile,
      program,
      [script],
      signal,
      false,
      undefined,
      async tmp => {
        const installed = path.join(tmp, "installed");
        if (!(await fs.lstat(installed)).isDirectory()) throw Error("Invalid build output");
        const output = await collectRSourceFiles(path.join(installed, name), signal, stage, mode, name);
        if (output.name !== name || output.version !== version) throw Error("Unexpected build metadata");
        outputDigest = digest(canonical(output.inventory));
      },
      undefined,
      compilerInfo ? { cc: compilerInfo.cc, cxx: compilerInfo.cxx, make: compilerInfo.make } : undefined,
    );
    signal?.throwIfAborted();
    if (!outputDigest)
      throw Error(
        "Isolated R source installation failed: " +
          JSON.stringify(result.rows[0]?.outputs).replaceAll(host, "<host>").slice(-1200),
      );
    const receipt = {
      plan,
      planDigest,
      outputDigest,
      sandbox: result.sandbox,
      log: JSON.stringify(result.rows[0].outputs).replaceAll(host, "<host>").slice(-4096),
    };
    const staged = await registerNative(host, "r", source, undefined, undefined, true, planDigest, signal, {
      directory: stage,
      baseDigest: profile.environmentDigest,
      packageName: name,
      receipt,
    });
    if (!("id" in staged)) throw Error("Expected staged R profile");
    // Smoke-test loading the package strictly against the read-only staged profile.
    try {
      const stagedProfile = await nativeProfile(host, "r", staged.id);
      const smoke = await runNativeCells(
        host,
        "r",
        stagedProfile.source,
        stagedProfile.profile,
        stagedProfile.program,
        ["library(" + JSON.stringify(name) + ', character.only=TRUE); "ok"'],
        signal,
      );
      if (smoke.rows[0]?.status !== "ok") throw Error("R package smoke test failed");
    } catch (err) {
      await fs.rm(path.join(host, "toolchains", "r-kernel", "versions", staged.id), {
        recursive: true,
        force: true,
        maxRetries: 5,
      });
      throw err;
    }
    return { ...staged, receipt };
  } finally {
    await fs.rm(stage, { recursive: true, force: true, maxRetries: 5 });
  }
}
