import { build } from "esbuild";
import { mkdir, copyFile, cp, rm, chmod } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

await rm("dist", { recursive: true, force: true });
await mkdir("dist/web", { recursive: true });
// Stage only an explicitly selected build input. The host verifies every file before use.
if (process.platform === "win32" && process.env.ADEPT_BUILD_TEX_KIT) {
  const kit = path.resolve(process.env.ADEPT_BUILD_TEX_KIT);
  const { verifyKit } = await import("../apps/server/src/texRuntime.ts");
  const stage = "dist/scientific-publishing";
  await mkdir(stage);
  await verifyKit(kit, stage);
  await copyFile(path.join(kit, "files.json"), path.join(stage, "files.json"));
}

await Promise.all([
  build({
    entryPoints: ["apps/desktop/src/main.ts"],
    bundle: true,
    outfile: "dist/main.mjs",
    platform: "node",
    format: "esm",
    target: "node24",
    alias: { "sync-fetch-undici": path.resolve("scripts/offline-bibtex.mjs") },
    external: ["electron", "node-pty"],
  }),
  build({
    entryPoints: ["apps/desktop/src/preload.ts"],
    bundle: true,
    outfile: "dist/preload.cjs",
    platform: "node",
    format: "cjs",
    external: ["electron"],
  }),
  build({
    entryPoints: ["apps/server/src/daemon.ts"],
    bundle: true,
    outfile: "dist/host-daemon.mjs",
    platform: "node",
    format: "esm",
    target: "node24",
    alias: { "sync-fetch-undici": path.resolve("scripts/offline-bibtex.mjs") },
    external: ["electron", "node-pty"],
  }),
  build({
    entryPoints: ["src/cli.ts"],
    bundle: true,
    outfile: "dist/cli.mjs",
    platform: "node",
    format: "esm",
    target: "node24",
    alias: { "sync-fetch-undici": path.resolve("scripts/offline-bibtex.mjs") },
    external: ["electron", "node-pty"],
  }),
  build({
    entryPoints: ["src/log-worker.ts"],
    bundle: true,
    outfile: "dist/log-worker.mjs",
    platform: "node",
    format: "esm",
    target: "node24",
  }),
  build({
    entryPoints: ["packages/science/src/mcp.ts"],
    bundle: true,
    outfile: "dist/science-mcp.mjs",
    platform: "node",
    format: "esm",
    target: "node24",
  }),
  build({
    entryPoints: ["packages/harness-conformance/src/mock-acp-agent.ts"],
    bundle: true,
    outfile: "dist/mock-acp-agent.mjs",
    platform: "node",
    format: "esm",
    target: "node24",
  }),
  build({
    entryPoints: ["packages/harness-conformance/src/mock-codex-agent.ts"],
    bundle: true,
    outfile: "dist/mock-codex-agent.mjs",
    platform: "node",
    format: "esm",
    target: "node24",
  }),
  build({
    entryPoints: ["apps/web/src/main.tsx"],
    bundle: true,
    outfile: "dist/web/app.js",
    platform: "browser",
    jsx: "automatic",
    minify: true,
    loader: {
      ".woff2": "file",
      ".woff": "file",
      ".ttf": "file",
    },
    assetNames: "fonts/[name]",
  }),
  copyFile("apps/web/index.html", "dist/web/index.html"),
  copyFile("apps/desktop/assets/icon.png", "dist/icon.png"),
  // Inert page the desktop opens at file:// and adept://app to copy storage across the origin change (#49).
  copyFile("apps/desktop/src/storage-migration.html", "dist/web/storage-migration.html"),
  copyFile("node_modules/pdfjs-dist/build/pdf.mjs", "dist/web/pdf.mjs"),
  copyFile("node_modules/pdfjs-dist/build/pdf.worker.mjs", "dist/web/pdf.worker.mjs"),
  copyFile("node_modules/pdfjs-dist/LICENSE", "dist/web/pdfjs-LICENSE"),
]);

const winSandboxExe = "packages/execution/native/win-sandbox/target/release/adept-win-sandbox.exe";
if (existsSync(winSandboxExe)) {
  await copyFile(winSandboxExe, "dist/adept-win-sandbox.exe");
} else if (process.platform === "win32") {
  const csSource = path.resolve("packages/execution/native/win-sandbox-cs/AdeptWinSandbox.cs");
  const csc = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe",
  );
  if (existsSync(csSource) && existsSync(csc)) {
    const outExe = path.resolve("dist/adept-win-sandbox.exe");
    const res = spawnSync(csc, ["/nologo", "/optimize+", "/platform:x64", `/out:${outExe}`, csSource], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
    });
    if (res.status !== 0) {
      console.warn("[build] csc.exe failed to compile adept-win-sandbox.exe:", res.stderr || res.stdout);
    }
  }
}

if (process.platform === "win32") {
  const keychainCs = path.resolve("packages/harness/native/win-keychain-cs/AdeptWinKeychain.cs");
  const csc = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe",
  );
  if (existsSync(keychainCs) && existsSync(csc)) {
    const outKeychainExe = path.resolve("dist/adept-win-keychain.exe");
    const res = spawnSync(csc, ["/nologo", "/optimize+", "/platform:x64", `/out:${outKeychainExe}`, keychainCs], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
    });
    if (res.status !== 0) {
      console.warn("[build] csc.exe failed to compile adept-win-keychain.exe:", res.stderr || res.stdout);
    }
  }
}

if (process.platform === "win32") {
  for (const name of ["adept-win-sandbox.exe", "adept-win-keychain.exe"]) {
    if (!existsSync("dist/" + name)) {
      console.warn(
        `[build] dist/${name} is missing. ADEPT from dist will report its sandbox or keychain as unavailable.`,
      );
    }
  }
}

// Bundle resolved node-pty runtime into dist/node_modules/node-pty so dist/host-daemon.mjs
// works identically in dev, clean-room os.tmpdir(), and packaged Electron without node_modules bloat.
const nodePtyPkg = path.resolve("node_modules/node-pty");
if (existsSync(nodePtyPkg)) {
  const realNodePty = realpathSync(nodePtyPkg);
  const destNodePty = path.resolve("dist/node_modules/node-pty");
  await mkdir(destNodePty, { recursive: true });
  for (const part of ["package.json", "lib", "build", "prebuilds"]) {
    const srcPart = path.join(realNodePty, part);
    if (existsSync(srcPart)) {
      await cp(srcPart, path.join(destNodePty, part), { recursive: true, dereference: true });
    }
  }
  if (process.platform !== "win32") {
    for (const rel of [
      `prebuilds/darwin-${process.arch}/spawn-helper`,
      "prebuilds/darwin-arm64/spawn-helper",
      "prebuilds/darwin-x64/spawn-helper",
      "build/Release/spawn-helper",
    ]) {
      const helper = path.join(destNodePty, rel);
      if (existsSync(helper)) {
        // On Linux and macOS no terminal starts without this bit.
        await chmod(helper, 0o755).catch(error => console.warn(`${helper} may not be executable: ${error.message}`));
      }
    }
  }
}
