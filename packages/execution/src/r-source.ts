import fs from "node:fs/promises";
import path from "node:path";
import { digest, canonical } from "../../contracts/src/index.ts";
import { nativeProfile, runNativeCells, registerNative } from "./native-cells.ts";

const INSTALLED_TOP_DIRS = new Set(["R", "Meta", "help", "html", "data", "doc"]);
const INSTALLED_ROOT_FILE = /^(DESCRIPTION|NAMESPACE|INDEX|MD5|CITATION|LICENSE(\.md)?|NEWS(\.md)?|README(\.md)?)$/;
const FORBIDDEN_BINARY_EXT = /\.(?:so|dll|dylib|exe|bat|cmd|sh|o|a|obj|lib|pyd|wasm)(?:\.\d+)*$/i;

// The pure-R profile has no compiler or network. Keep build input and installed
// files bounded, and copy only ordinary pure-R files after the sandbox has exited.
export async function collectPureRFiles(root: string, signal?: AbortSignal, copy?: string) {
  const inventory: { file: string; sha256: string }[] = [];
  const input: string[] = [];
  let description = "",
    remaining = copy ? 32 * 1024 * 1024 : 1024 * 1024,
    entries = 0;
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
        if (!copy && (relative || !["R", "man", "data"].includes(name)))
          throw Error("Only pure R sources with R, man and data directories are supported");
        if (copy && !relative && !INSTALLED_TOP_DIRS.has(name))
          throw Error("Unsupported installed R package directory: " + name);
        if (copy) await fs.mkdir(path.join(copy, file));
        await visit(file);
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > remaining) throw Error("Unsafe or oversized package file");
      if (!copy && !relative && !/^(DESCRIPTION|NAMESPACE|LICENSE(\.md)?|NEWS(\.md)?|README(\.md)?)$/.test(name))
        throw Error("Unsupported package root file");
      if (copy && !relative && !INSTALLED_ROOT_FILE.test(name))
        throw Error("Unsupported installed R package root file: " + name);
      if (copy && FORBIDDEN_BINARY_EXT.test(name))
        throw Error("Native binary file forbidden in pure R package output: " + file);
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
  return { name, version, inventory, input };
}
const files = collectPureRFiles;

export async function prepareRSource(host: string, root: string, approved?: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { source, profile, program, profileDigest } = await nativeProfile(host, "r");
  const { name, version, inventory, input } = await files(root, signal);
  const existing = await fs.readdir(path.join(source, "lib/R/library"));
  if (existing.some(n => n.toLowerCase() === name.toLowerCase()))
    throw Error("Package already installed in base profile");
  const plan = {
    name,
    version,
    inventory,
    sourceDigest: digest(canonical(inventory)),
    profileDigest,
    tool: "R CMD INSTALL",
    runtime: profile.version,
    network: false,
    compiler: "pure R only",
  };
  const planDigest = digest(canonical(plan));
  if (approved === undefined) return { ...plan, planDigest };
  if (approved !== planDigest) throw Error("R source or environment changed. Review the build plan again.");
  const stage = await fs.mkdtemp(path.join(host, "package-"));
  try {
    const script = [
      'src <- file.path(tempdir(),"' + name + '")',
      'lib <- file.path(dirname(tempdir()),"installed")',
      "stopifnot(dir.create(src),dir.create(lib))",
      'for (sub in c("R","man","data")) dir.create(file.path(src,sub))',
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
        const output = await files(path.join(installed, name), signal, stage);
        if (output.name !== name || output.version !== version) throw Error("Unexpected build metadata");
        outputDigest = digest(canonical(output.inventory));
      },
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
      if (smoke.rows[0]?.status !== "ok") throw Error("Pure R package smoke test failed");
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
