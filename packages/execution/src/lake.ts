import { stageMathlib, mathlibPlan } from "./mathlib.ts";
import fs from "node:fs/promises";
import path from "node:path";
import { digest, normalizeSandboxGrant } from "../../contracts/src/index.ts";
import { prepareLakeSandbox } from "./sandbox.ts";
import { executeSandboxedOnce, sandboxedRunError } from "./sandbox-runner.ts";
import { fileDigest } from "./archives.ts";
import { windowsLakeDriver, simpleLakeLibraries } from "./lake-windows.ts";
import { version } from "./lean-install.ts";

// A fresh source-only project. Nothing in .lake, user startup files or external
// dependency caches is carried over. Successful elaboration does not grant QED.
export async function checkLakeProject(
  prefix: string,
  stagingRoot: string,
  root: string,
  entry: string,
  files: string[],
  signal?: AbortSignal,
  mathlib = false,
) {
  signal?.throwIfAborted();
  const toolchain = await fs.realpath(prefix);
  const suffix = process.platform === "win32" ? ".exe" : "";
  async function tool(name: string) {
    const exe = path.join(toolchain, "bin", name + suffix);
    const sha = await fileDigest(exe, signal);
    if (
      (await fs.realpath(exe)) !== exe ||
      sha !== (await fs.readFile(path.join(toolchain, name + ".sha256"), "utf8")).trim()
    )
      throw Error("Toolchain mismatch: " + name);
    return { exe, sha };
  }
  const lean = await tool("lean"),
    lake = await tool("lake");
  const inputs = [entry, ...files];
  const configs = files.filter(n => n === "lakefile.toml" || n === "lakefile.lean");
  if (
    inputs.length > 256 ||
    configs.length !== 1 ||
    !entry.endsWith(".lean") ||
    entry === "lakefile.lean" ||
    new Set(inputs.map(n => n.toLowerCase())).size !== inputs.length
  )
    throw Error("Expected an entry point, a single Lake configuration and unique sources");
  const base = await fs.realpath(root);
  const pin = await fs.lstat(path.join(base, "lean-toolchain")).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return null;
  });
  if (pin) {
    if (!pin.isFile() || pin.nlink !== 1 || pin.size > 256) throw Error("Unsafe lean-toolchain");
    if (!inputs.includes("lean-toolchain")) inputs.push("lean-toolchain");
  }
  const grant = normalizeSandboxGrant({
    requireOsSandbox: true,
    network: "deny",
    requiredControls: ["fs-ro-inputs", "fs-staging-only", "net-deny", "proc-tree-kill"],
    timeoutMs: mathlib ? 600000 : 90000,
    maxProcesses: 32,
    maxMemoryMiB: 3072,
    maxOutputBytes: 1048576,
  });
  const attemptDir = await fs.mkdtemp(path.join(stagingRoot, "lake-"));
  try {
    const [attemptIn, attemptOut, attemptTmp] = ["in", "out", "tmp"].map(n => path.join(attemptDir, n));
    for (const d of [attemptIn, attemptOut, attemptTmp]) await fs.mkdir(d);
    const sources = [];
    let piped = false;
    let size = 0;
    for (const n of inputs) {
      signal?.throwIfAborted();
      if (
        n.length > 240 ||
        (n !== "lean-toolchain" &&
          n !== "lakefile.toml" &&
          !/^(?:[A-Za-z_][A-Za-z_0-9]*\/)*[A-Za-z_][A-Za-z_0-9]*\.lean$/.test(n)) ||
        /(?:^|\/)(?:con|nul|aux|prn|com\d|lpt\d)(?:\.|\/)/i.test(n)
      )
        throw Error("Invalid Lake source name");
      const src = path.join(base, n);
      const info = await fs.lstat(src);
      if (!info.isFile() || info.nlink !== 1 || (await fs.realpath(src)) !== src || (size += info.size) > 8388608)
        throw Error("Unsafe or oversized Lake source");
      const bytes = await fs.readFile(src, { signal });
      if (bytes.length !== info.size || bytes.includes(0)) throw Error("Invalid or changed Lake source");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (n === "lean-toolchain" && text.trim() !== "leanprover/lean4:v" + version)
        throw Error("Unsupported lean-toolchain. Expected leanprover/lean4:v" + version);
      if ((mathlib || process.platform === "win32") && n === "lakefile.toml")
        piped = simpleLakeLibraries(
          text,
          files.filter(f => f.endsWith(".lean")),
        );
      sources.push({ name: n, digest: digest(bytes) });
      const frozen = path.join(attemptIn, n);
      await fs.mkdir(path.dirname(frozen), { recursive: true });
      await fs.writeFile(frozen, bytes, { flag: "wx" });
      if (n !== entry) {
        const staged = path.join(attemptOut, n);
        await fs.mkdir(path.dirname(staged), { recursive: true });
        await fs.writeFile(staged, bytes, { flag: "wx" });
      }
    }
    if (mathlib) {
      if (!piped) throw Error("Mathlib requires a simple lakefile.toml with default lean_lib entries");
      await stageMathlib(stagingRoot, attemptIn, inputs, signal);
    }
    const driver = "_adept-lake-driver.lean";
    if (piped) await fs.writeFile(path.join(attemptIn, driver), windowsLakeDriver, { flag: "wx" });
    const spec = prepareLakeSandbox(
      {
        entrypointLogical: piped ? driver : entry,
        scriptArgs: piped ? inputs.filter(n => n.endsWith(".lean")) : [],
        attemptDir,
        attemptIn,
        attemptOut,
        attemptTmp,
        grant,
        extraEnv: { LEAN_NUM_THREADS: "1" },
      },
      lake.exe,
      version,
      piped ? lean.exe : undefined,
    );
    const start = performance.now();
    const result = await executeSandboxedOnce(spec, grant, signal);
    const error = sandboxedRunError(result);
    const diagnostics = (result.stdout.toString() + result.stderr.toString())
      .replaceAll(attemptDir, "<stage>")
      .replaceAll(toolchain, "<toolchain>");
    return {
      status: error ? "failed" : "compiled",
      error,
      exitCode: result.exitCode,
      elapsedMs: Math.round(performance.now() - start),
      sandbox: result.sandbox.driver,
      version,
      ...(mathlib ? { mathlibPlanDigest: mathlibPlan().planDigest } : {}),
      leanDigest: lean.sha,
      lakeDigest: lake.sha,
      ...(piped ? { driverDigest: digest(windowsLakeDriver) } : {}),
      entry,
      sources,
      diagnostics,
    };
  } finally {
    await fs.rm(attemptDir, { recursive: true, force: true, maxRetries: 5 });
  }
}
