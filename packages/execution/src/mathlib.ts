import fs from "node:fs/promises";
import path from "node:path";
import { canonical, digest } from "../../contracts/src/index.ts";
import { download, extract, fileDigest } from "./archives.ts";
import { mathlibArchives } from "./mathlib-pins.ts";
import { version } from "./lean-install.ts";

const roots = [
  "Mathlib",
  "Plausible",
  "LeanSearchClient",
  "ImportGraph",
  "ProofWidgets",
  "Aesop",
  "Qq",
  "Batteries",
  "Cli",
];
export function mathlibPlan() {
  const spec = { version, packages: mathlibArchives, bytes: mathlibArchives.reduce((n, p) => n + p.size, 0) };
  return { ...spec, planDigest: digest(canonical(spec)) };
}
function cache(host: string) {
  return path.join(host, "toolchains", "archives", "mathlib");
}
export async function isMathlibCached(host: string): Promise<boolean> {
  const dir = cache(host);
  for (const p of mathlibArchives) {
    const info = await fs.lstat(path.join(dir, p.sha256 + ".tgz")).catch(() => null);
    if (!info || !info.isFile() || info.size !== p.size) return false;
  }
  return true;
}
export async function installMathlib(host: string, approved: string, signal?: AbortSignal) {
  const plan = mathlibPlan();
  if (approved !== plan.planDigest) throw Error("Review the Mathlib plan again");
  const dir = cache(host);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  for (const p of plan.packages) {
    signal?.throwIfAborted();
    const archive = path.join(dir, p.sha256 + ".tgz");
    const info = await fs.lstat(archive).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return undefined;
    });
    if (!info) await download(p.url, archive, p.sha256, signal);
    else if (!info.isFile() || info.size !== p.size || (await fileDigest(archive, signal)) !== p.sha256)
      throw Error("Mathlib cache mismatch: " + p.name);
  }
  return { version, planDigest: approved, sources: plan.packages.length };
}

// Only the pinned library sources enter the read-only input. Do not activate
// dependency lakefiles, git hooks, native extensions or precompiled oleans.
export async function stageMathlib(host: string, target: string, sources: string[], signal?: AbortSignal) {
  if (sources.some(n => roots.some(root => n.toLowerCase().split(/[./]/)[0] === root.toLowerCase())))
    throw Error("A project file shadows a pinned Lean library");
  const tmp = await fs.mkdtemp(path.join(host, "mathlib-"));
  try {
    const names: string[] = [];
    for (const [i, p] of mathlibArchives.entries()) {
      signal?.throwIfAborted();
      const root = roots[i];
      const original = path.join(cache(host), p.sha256 + ".tgz");
      const archive = path.join(tmp, p.name + ".tgz");
      const info = await fs.lstat(original);
      if (!info.isFile() || info.size !== p.size) throw Error("Invalid Mathlib archive");
      await fs.copyFile(original, archive);
      if ((await fileDigest(archive, signal)) !== p.sha256) throw Error("Mathlib archive digest mismatch: " + p.name);
      const dir = path.join(tmp, p.name);
      await fs.mkdir(dir);
      const [, repo, ref] = p.url.match(/\/([^/]+)\/tar\.gz\/([a-f0-9]+)$/)!;
      await extract(archive, dir, signal, { prefix: repo + "-" + ref, root });
      const base = dir;
      const library = path.join(base, root);
      for (const name of [
        root + ".lean",
        ...(await fs.readdir(library, { recursive: true }))
          .filter(n => n.endsWith(".lean"))
          .map(n => root + "/" + n.replaceAll("\\", "/")),
      ]) {
        signal?.throwIfAborted();
        if (!/^[\p{L}\p{N}_'.\/]+$/u.test(name) || name.includes("..")) throw Error("Invalid Lean module: " + name);
        const source = path.join(base, name);
        if (!(await fs.lstat(source)).isFile()) throw Error("Unexpected input type");
        const dest = path.join(target, name);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.rename(source, dest);
        names.push(name);
      }
    }
    await fs.writeFile(path.join(target, "_adept-modules.txt"), names.sort().join("\n"), { flag: "wx" });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}
