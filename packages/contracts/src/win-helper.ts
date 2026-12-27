import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import path from "node:path";
import { appFile, builtFile, runsFromSources } from "./app-files.ts";
import { resolveHostDir } from "./host-dir.ts";
import { digest } from "./node.ts";

// The two Windows helpers are built with ADEPT. Where one is missing, ADEPT compiles it, once, with the compiler of
// .NET, but only when it runs from the sources. An app without its helpers is damaged, and it says so. One helper gets
// the keys of the user and the other starts the scripts, so nobody else may put a program in their place. That rules
// out the temporary folder: agents may write there, also in a sandbox of their own. A digest would not help: the
// compiler writes a new ID into each program, so only a list of our own could tell a right one, and the list would need
// such a folder too.

let hostDir: string | undefined;

/** Tells this process which host folder it works for. Without it, that is the one that a new host would take. */
export function keepHelpersIn(dir: string) {
  hostDir = dir;
}

/** Why there is no helper `name`, for the user. */
export const helperMissing = (name: string) =>
  runsFromSources()
    ? `${name}.exe could not be compiled`
    : `${builtFile(name + ".exe")} is missing. Install ADEPT again, or run "pnpm build" in its repository`;

/**
 * The compiled helper `name` from the C# file `source` of ADEPT, or null if there is none. It lies in the host folder, and
 * its name tells the source that it was made of. A bundle never compiles one.
 */
export function compiledHelper(name: string, source: string): string | null {
  if (!runsFromSources()) return null;
  const csSource = appFile(source);
  const csc = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe",
  );
  if (!fs.existsSync(csSource) || !fs.existsSync(csc)) return null;

  const cacheDir = path.join(hostDir ?? resolveHostDir(), "helpers");
  const compiled = path.join(cacheDir, `${name}-${digest(fs.readFileSync(csSource)).slice(0, 16)}.exe`);
  if (fs.existsSync(compiled)) return compiled;

  const tmpOut = `${compiled}.${process.pid}.tmp.exe`;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const res = spawnSync(csc, ["/nologo", "/optimize+", "/platform:x64", `/out:${tmpOut}`, csSource], {
      // csc.exe looks for System.dll and its other references in the current folder first.
      cwd: path.dirname(csc),
      // It also writes a part of the program to the temporary folder and reads it back.
      env: { ...process.env, TEMP: cacheDir, TMP: cacheDir },
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
    });
    // Fails if another process was faster and its helper runs already. That one is as good.
    if (res.status === 0) fs.renameSync(tmpOut, compiled);
  } catch (error) {
    if (!fs.existsSync(compiled)) console.error(`${name} could not be compiled: ${(error as Error).message}`);
  } finally {
    fs.rmSync(tmpOut, { force: true });
  }
  return fs.existsSync(compiled) ? compiled : null;
}
