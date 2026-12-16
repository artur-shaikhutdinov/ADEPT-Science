// Run with pnpm exec electron test/v063c1-render.cjs
const { app, BrowserWindow } = require("electron");
const { buildSync } = require("esbuild");
const path = require("node:path"),
  fs = require("node:fs");
const tmp = fs.mkdtempSync(path.join(app.getPath("temp"), "adept-render-"));
app.setPath("userData", tmp);
app
  .whenReady()
  .then(async () => {
    const script = buildSync({
      stdin: {
        resolveDir: process.cwd(),
        loader: "tsx",
        contents: `
    import React from "react"
    import {flushSync} from "react-dom"
    import {createRoot} from "react-dom/client"
    import {Plot} from "./apps/web/src/components/ScientificPlot/Plot.tsx"
    window.run=async()=>{
      const node=document.createElement('div')
      document.body.append(node)
      const root=createRoot(node)
      const x=Array.from({length:100000},(_,i)=>i/1000)
      const axis={label:'x',unit:'s'}
      const data={title:'Scientific plot',xAxis:axis,yAxis:{label:'y',unit:'V'},series:[{id:'data',label:'Signal',x,y:x.map(Math.sin)}]}
      const frames=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
      async function time(f){const start=performance.now();f();await frames();return performance.now()-start}
      const initial=await time(()=>flushSync(()=>root.render(<Plot source={{}} data={data} identity='speed' t={(ru,en)=>en}/>)))
      const svg=node.querySelector('svg[role=img]')
      if(!svg)throw Error('No plot')
      const box=svg.getBoundingClientRect()
      const p95=async(f)=>{
         const samples=[]
         for(let i=0;i<33;i++){const ms=await time(()=>f(i));if(i>=3)samples.push(ms)}
         return samples.sort((a,b)=>a-b)[28]
      }
      const zoom=await p95(i=>svg.dispatchEvent(new KeyboardEvent('keydown',{key:i%2?'-':'+',bubbles:true})))
      const hover=await p95(i=>svg.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientX:box.x+80+i*10,clientY:box.y+120})))
      if(!svg.querySelector('[data-cursor]'))throw Error('No crosshair')
      root.unmount()
      return {initial,zoom,hover}
    }`,
      },
      bundle: true,
      write: false,
      define: { "process.env.NODE_ENV": '"production"' },
    }).outputFiles[0].text;
    const win = new BrowserWindow({
      show: false,
      paintWhenInitiallyHidden: true,
      width: 960,
      height: 720,
      webPreferences: { offscreen: true, sandbox: true, backgroundThrottling: false },
    });

    win.webContents.setFrameRate(60);
    await win.loadURL("data:text/html,<body></body>");
    const memory = () =>
      app.getAppMetrics().find((m) => m.pid === win.webContents.getOSProcessId()).memory.workingSetSize;
    await win.webContents.executeJavaScript(script);
    const rss = memory();
    console.log(await win.webContents.executeJavaScript("window.run()"), "delta KiB", memory() - rss);
    win.destroy();
    app.quit();
  })
  .catch((e) => {
    console.error(e);
    app.exit(1);
  });
app.on("quit", () => {
  try {
    fs.rmSync(tmp, { force: true, recursive: true });
  } catch {}
});
