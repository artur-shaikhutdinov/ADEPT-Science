import { build } from "esbuild";
import { mkdir, copyFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";

await rm("dist", { recursive: true, force: true });
await mkdir("dist/web", { recursive: true });

await Promise.all([
  build({
    entryPoints: ["apps/desktop/src/main.ts"],
    bundle: true,
    outfile: "dist/main.mjs",
    platform: "node",
    format: "esm",
    target: "node24",
    external: ["electron"],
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
    external: ["electron"],
  }),
  build({
    entryPoints: ["src/cli.ts"],
    bundle: true,
    outfile: "dist/cli.mjs",
    platform: "node",
    format: "esm",
    target: "node24",
    external: ["electron"],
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
]);

const winSandboxExe = "packages/execution/native/win-sandbox/target/release/adept-win-sandbox.exe";
if (existsSync(winSandboxExe)) {
  await copyFile(winSandboxExe, "dist/adept-win-sandbox.exe");
}
