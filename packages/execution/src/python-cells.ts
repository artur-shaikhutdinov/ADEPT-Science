import type { KernelProgress } from "../../contracts/src/notebook.ts";
import type { LiveKernel } from "./live-kernel.ts";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { widgetControl, normalizeSandboxGrant, digest } from "../../contracts/src/index.ts";
import { prepareKernelSandbox } from "./sandbox.ts";
import { executeSandboxedOnce, sandboxedRunError } from "./sandbox-runner.ts";

// A new kernel per explicitly selected batch. The client runs inside the same isolation
// boundary. Its messages are untrusted data, never evidence of a scientific check.
const bridge = String.raw`
import asyncio, json, math, os, sys
from pathlib import Path
def _adept_json_safe(obj):
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if isinstance(obj, dict):
        return {k: _adept_json_safe(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_adept_json_safe(v) for v in obj]
    return obj
def _adept_main():
    _nonce=os.environ.pop("ADEPT_FRAME_NONCE","")
    base=Path(__file__).parent
    scratch=os.environ.get("TMPDIR",os.environ.get("TEMP",os.getcwd()))
    os.environ.update(IPYTHONDIR=scratch,JUPYTER_RUNTIME_DIR=scratch,HOME=scratch,USERPROFILE=scratch)
    import zmq
    from jupyter_core.utils import ensure_event_loop
    from ipykernel.inprocess.manager import InProcessKernelManager
    cells=json.loads((base/"cells.json").read_text(encoding="utf8"))
    manager=InProcessKernelManager()
    manager.start_kernel()
    # InProcessKernel redirects sys streams after setting the shell parent.
    # Set the actual OutStreams explicitly so orphaned or late messages stay excluded.
    kernel=manager.kernel
    parent_handler=kernel.set_parent
    def set_parent(ident,parent,channel="shell"):
        parent_handler(ident,parent,channel)
        if channel=="shell":
            kernel.stdout.set_parent(parent)
            kernel.stderr.set_parent(parent)
    kernel.set_parent=set_parent
    client=manager.client()
    client.start_channels()
    results=[]
    displays={}
    seen_controls={}
    try:
        for source in cells:
            msg=client.execute(source,allow_stdin=False)
            reply=client.get_shell_msg(timeout=10)
            if reply["parent_header"].get("msg_id")!=msg:
                raise RuntimeError("unexpected shell reply")
            outputs=[]
            clear=False
            while True:
                event=client.get_iopub_msg(timeout=10)
                if event["parent_header"].get("msg_id")!=msg:
                    continue
                kind=event["msg_type"]
                data=event["content"]
                if kind=="status" and data["execution_state"]=="idle":
                    break
                if kind=="clear_output":
                    clear=data.get("wait",False)
                    if not clear:
                        outputs.clear()
                if kind in ("display_data","update_display_data","execute_result"):
                    display_id=data.get("transient",{}).get("display_id")
                    if display_id:
                        for previous in displays.get(display_id,[]):
                            previous["data"]=data["data"]
                            previous["metadata"]=data["metadata"]
                if kind in ("stream","display_data","execute_result","error"):
                    if clear:
                        outputs.clear()
                        clear=False
                    outputs.append({"output_type":kind,**data})
                    if kind in ("display_data","execute_result") and display_id:
                        displays.setdefault(display_id,[]).append(outputs[-1])
            controls=[]
            if "ipywidgets" in sys.modules:
                import ipywidgets as widgets
                _bool_types=(widgets.Checkbox,widgets.ToggleButton)
                _bounded_int=(widgets.IntSlider,widgets.BoundedIntText)
                _bounded_float=(widgets.FloatSlider,widgets.BoundedFloatText)
                _unbounded_num=(widgets.IntText,widgets.FloatText)
                _choice_types=(widgets.Dropdown,widgets.RadioButtons,widgets.Select)
                _allowed=_bool_types+_bounded_int+_bounded_float+_unbounded_num+_choice_types+(widgets.Text,)
                for name, obj in list(kernel.shell.user_ns.items()):
                    if len(seen_controls)>=64: break
                    if not (name.isascii() and name.isidentifier() and not name.startswith("_") and len(name)<=64): continue
                    if type(obj) not in _allowed or id(obj) in seen_controls: continue
                    kind=type(obj).__name__
                    desc=str(getattr(obj,"description",""))[:128]
                    val=obj.value
                    if type(obj) in _bool_types:
                        if not isinstance(val,bool): continue
                        props=dict(variable=name,kind=kind,description=desc,value=val)
                    elif type(obj) in _bounded_int+_bounded_float:
                        if isinstance(val,bool) or not isinstance(val,(int,float)) or not math.isfinite(val): continue
                        step=getattr(obj,"step",None)
                        step=step if (not isinstance(step,bool) and isinstance(step,(int,float)) and math.isfinite(step) and step>0) else (1 if type(obj) in _bounded_int else 0.1)
                        props=dict(variable=name,kind=kind,description=desc,value=val,min=obj.min,max=obj.max,step=step)
                    elif type(obj) in _unbounded_num:
                        if isinstance(val,bool) or not isinstance(val,(int,float)) or not math.isfinite(val): continue
                        props=dict(variable=name,kind=kind,description=desc,value=val)
                    elif type(obj) in _choice_types:
                        raw_opts=list(getattr(obj,"_options_values",getattr(obj,"options",())))
                        if not raw_opts or len(raw_opts)>256: continue
                        if not all(isinstance(v,(str,int,float,bool)) and (not isinstance(v,float) or math.isfinite(v)) and (not isinstance(v,str) or len(v)<=256) for v in raw_opts): continue
                        if val not in raw_opts: continue
                        props=dict(variable=name,kind=kind,description=desc,options=raw_opts,value=val)
                    elif type(obj) is widgets.Text:
                        if not isinstance(val,str) or len(val)>1024: continue
                        props=dict(variable=name,kind=kind,description=desc,value=val)
                    else:
                        continue
                    seen_controls[id(obj)]=props
                    controls.append(props)
            results.append({"message":msg,"status":reply["content"]["status"],"outputs":outputs,"controls":controls})
            if (base/"live").is_file():
                import time
                print("\nADEPT_CELL_"+_nonce+"="+str(len(results))+":"+json.dumps(_adept_json_safe(results[-1]),allow_nan=False),file=sys.__stdout__,flush=True)
                nxt=base/("live-"+str(len(results)+1)+".json")
                while not nxt.is_file():
                    time.sleep(.05)
                cells.append(json.loads(nxt.read_text(encoding="utf8")))
                seen_controls.clear()
                continue
            if results[-1]["status"]!="ok":
                break
    finally:
        client.stop_channels()
        thread=manager.kernel.iopub_thread
        async def drain():
            tasks=[t for t in asyncio.all_tasks() if t is not asyncio.current_task()]
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks,return_exceptions=True)
        asyncio.run_coroutine_threadsafe(drain(),thread.io_loop.asyncio_loop).result(timeout=3)
        manager.shutdown_kernel()
        loop=ensure_event_loop()
        loop.run_until_complete(loop.shutdown_asyncgens())
        loop.run_until_complete(loop.shutdown_default_executor())
        loop.close()
        zmq.Context.instance().destroy(linger=0)
    print("\nADEPT_ROWS_"+_nonce+"="+json.dumps(_adept_json_safe(results),allow_nan=False),file=sys.__stdout__,flush=True)
_adept_main()
`;
const output = z.discriminatedUnion("output_type", [
  z.object({ output_type: z.literal("stream"), name: z.enum(["stdout", "stderr"]), text: z.string() }),
  z.object({ output_type: z.literal("error"), ename: z.string(), evalue: z.string(), traceback: z.array(z.string()) }),
  ...(["display_data", "execute_result"] as const).map(kind =>
    z.object({
      output_type: z.literal(kind),
      data: z.record(z.string(), z.unknown()),
      metadata: z.record(z.string(), z.unknown()),
      execution_count: z.number().int().nullable().optional(),
    }),
  ),
]);
export const notebookRows = z
  .array(
    z.strictObject({
      message: z.string().min(1).max(256),
      status: z.enum(["ok", "error"]),
      outputs: z.array(output),
      controls: z.array(widgetControl).max(64).optional(),
    }),
  )
  .min(1);
export class KernelFault extends Error {
  readonly code: "kernelTimeout" | "kernelLimit" | "kernelExit" | "kernelProfile" | "kernelReply";
  constructor(code: KernelFault["code"], message: string) {
    super(message);
    this.code = code;
  }
}
export function checkedRows(result: Parameters<typeof sandboxedRunError>[0], json: string, sources: string[]) {
  const error = sandboxedRunError(result);
  if (error)
    throw new KernelFault(
      result.timedOut
        ? "kernelTimeout"
        : result.resourceFailed || result.outputLimitExceeded
          ? "kernelLimit"
          : "kernelExit",
      error,
    );
  try {
    const rows = notebookRows.parse(JSON.parse(json));
    validateSequence(rows, sources);
    return rows;
  } catch {
    throw new KernelFault("kernelReply", "Invalid kernel reply");
  }
}
function validateSequence(rows: z.infer<typeof notebookRows>, sources: string[]) {
  if (
    rows.length > sources.length ||
    rows.some((r, i) => r.status === "error" && i !== rows.length - 1) ||
    (rows.length < sources.length && rows.at(-1)?.status !== "error") ||
    new Set(rows.map(r => r.message)).size !== rows.length
  )
    throw Error("Invalid notebook reply sequence");
}
export async function runPythonCells(
  stagingRoot: string,
  runtime: { dependencies: string; exe: string; python: string; executableDigest: string; environmentDigest?: string },
  sources: string[],
  signal?: AbortSignal,
  live?: LiveKernel,
  progress?: (p: KernelProgress) => void,
) {
  signal?.throwIfAborted();
  const { dependencies } = runtime;
  const attemptDir = await fs.mkdtemp(path.join(stagingRoot, "kernel-"));
  try {
    const [attemptIn, attemptOut, attemptTmp] = ["in", "out", "tmp"].map(name => path.join(attemptDir, name));
    for (const dir of [attemptIn, attemptOut, attemptTmp]) await fs.mkdir(dir);
    const tree = createHash("sha256");
    let files = 0;
    async function stage(relative: string) {
      const dir = path.join(dependencies, relative);
      const entries = await fs.readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        signal?.throwIfAborted();
        if (entry.name === "__pycache__") continue;
        const name = path.join(relative, entry.name);
        const target = path.join(attemptIn, name);
        if (entry.isDirectory()) {
          await fs.mkdir(target);
          await stage(name);
        } else if (entry.isFile()) {
          const bytes = await fs.readFile(path.join(dependencies, name), { signal });
          tree.update(JSON.stringify([name, digest(bytes)]));
          await fs.writeFile(target, bytes, { flag: "wx", signal });
          progress?.({ phase: "staging", files: ++files });
        } else throw Error("Unexpected dependency entry");
      }
    }
    await stage("");
    const environmentDigest = tree.digest("hex");
    signal?.throwIfAborted();
    const entrypointLogical = "adept_kernel.py";
    await fs.writeFile(path.join(attemptIn, entrypointLogical), bridge, { flag: "wx" });
    await fs.writeFile(path.join(attemptIn, "cells.json"), JSON.stringify(sources), { flag: "wx" });
    const grant = normalizeSandboxGrant({
      requireOsSandbox: true,
      requiredControls: ["fs-ro-inputs", "fs-staging-only", "net-deny", "proc-tree-kill"],
      timeoutMs: live ? 180000 : 60000,
      network: "deny",
      maxProcesses: 16,
      maxMemoryMiB: 1024,
      maxOutputBytes: 4194304,
    });
    const frameNonce = randomBytes(16).toString("hex");
    const spec = prepareKernelSandbox(
      {
        entrypointLogical,
        attemptDir,
        attemptIn,
        attemptOut,
        attemptTmp,
        grant,
        scriptArgs: [],
        extraEnv: { PYDEVD_DISABLE_FILE_VALIDATION: "1", ADEPT_FRAME_NONCE: frameNonce },
      },
      runtime.exe,
      runtime.python,
    );
    if (
      (runtime.environmentDigest && runtime.environmentDigest !== environmentDigest) ||
      digest(await fs.readFile(runtime.exe)) !== runtime.executableDigest
    )
      throw new KernelFault("kernelProfile", "Kernel environment changed");
    await live?.attach(attemptIn, frameNonce);
    progress?.({ phase: "executing" });
    const result = await executeSandboxedOnce(
      spec,
      grant,
      signal,
      live?.chunk,
      live
        ? {
            liveMode: true,
            onResetTimer: reset => {
              live.onActivity = reset;
            },
          }
        : undefined,
    );
    const framePrefix = "ADEPT_ROWS_" + frameNonce + "=";
    const frameLine = result.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .findLast(l => l.startsWith(framePrefix));
    const rows = checkedRows(result, frameLine ? frameLine.slice(framePrefix.length) : "", sources);
    return {
      rows,
      environmentDigest,
      executableDigest: runtime.executableDigest,
      python: spec.runtimeInfo.version,
      adapterDigest: digest(bridge),
      sandbox: result.sandbox.driver,
    };
  } finally {
    progress?.({ phase: "cleaning" });
    await fs.rm(attemptDir, { recursive: true, force: true, maxRetries: 5 });
  }
}
