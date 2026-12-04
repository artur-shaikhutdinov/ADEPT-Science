import {build} from "esbuild";
import {mkdir,copyFile} from "node:fs/promises";
await mkdir("dist",{recursive:true});
await Promise.all([
  build({entryPoints:["desktop/main.ts","src/daemon.ts","src/log-worker.ts","src/cli.ts"],bundle:true,
    outdir:"dist",outbase:".",entryNames:"[name]",outExtension:{".js":".mjs"},platform:"node",format:"esm",target:"node24",external:["electron"]}),
  build({entryPoints:["desktop/preload.ts"],bundle:true,outfile:"dist/preload.cjs",platform:"node",format:"cjs",external:["electron"]}),
  build({entryPoints:["desktop/ui.tsx"],bundle:true,outfile:"dist/ui.js",platform:"browser",jsx:"automatic",minify:true}),
  ...["index.html","styles.css"].map(f=>copyFile("desktop/"+f,"dist/"+f))
]);
