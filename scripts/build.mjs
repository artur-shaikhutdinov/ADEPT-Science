import { build } from "esbuild";
import { mkdir, copyFile } from "node:fs/promises";
import { existsSync } from "node:fs";

await mkdir("dist", { recursive: true });
await Promise.all([
  build({
    entryPoints: ["desktop/main.ts", "src/daemon.ts", "src/log-worker.ts", "src/cli.ts"],
    bundle: true,
    outdir: "dist",
    outbase: ".",
    entryNames: "[name]",
    outExtension: { ".js": ".mjs" },
    platform: "node",
    format: "esm",
    target: "node24",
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
    entryPoints: ["packages/science/src/mcp.ts"],
    bundle: true,
    outfile: "dist/science-mcp.mjs",
    platform: "node",
    format: "esm",
    target: "node24",
  }),
  build({
    entryPoints: ["desktop/preload.ts"],
    bundle: true,
    outfile: "dist/preload.cjs",
    platform: "node",
    format: "cjs",
    external: ["electron"],
  }),
  build({
    entryPoints: ["desktop/ui.tsx"],
    bundle: true,
    outfile: "dist/ui.js",
    platform: "browser",
    jsx: "automatic",
    minify: true,
  }),
  ...["index.html", "styles.css"].map(f => copyFile("desktop/" + f, "dist/" + f)),
]);

const winSandboxExe = "packages/execution/native/win-sandbox/target/release/adept-win-sandbox.exe";
if (existsSync(winSandboxExe)) {
  await copyFile(winSandboxExe, "dist/adept-win-sandbox.exe");
}
