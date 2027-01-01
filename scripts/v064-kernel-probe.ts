// Windows feasibility test. Use an isolated pip --target tree, never the user's Python site directory.
// python -m pip install --only-binary=:all: --target .tools/v064-jupyter ipykernel==7.4.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeSandboxGrant } from "../packages/contracts/src/index.ts";
import { prepareSandboxSpawn } from "../packages/execution/src/sandbox.ts";

assert.equal(process.platform, "win32");
const deps = path.resolve(".tools/v064-jupyter");
assert.ok(
  fs.existsSync(path.join(deps, "ipykernel", "__init__.py")),
  "Install ipykernel with pip --target .tools/v064-jupyter",
);
const attemptDir = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT ядро "));
try {
  const [attemptIn, attemptOut, attemptTmp] = ["in", "out", "tmp"].map(name => {
    const dir = path.join(attemptDir, name);
    fs.mkdirSync(dir);
    return dir;
  });
  fs.cpSync(deps, attemptIn, {
    recursive: true,
    filter: source => !fs.lstatSync(source).isSymbolicLink() && path.basename(source) !== "__pycache__",
  });
  fs.writeFileSync(
    path.join(attemptIn, "probe.py"),
    `
import asyncio, sys, zmq
from jupyter_core.utils import ensure_event_loop
from ipykernel.inprocess.manager import InProcessKernelManager
import ipykernel
manager = InProcessKernelManager()
manager.start_kernel()
client = manager.client()
client.start_channels()
try:
    if sys.argv[1] == "cancel":
        print("CANCEL_READY", flush=True)
        client.execute("import time; time.sleep(60)")
        raise RuntimeError("expected cancellation")
    for code in ["a = 6", "a * 7"]:
        msg_id = client.execute(code)
        reply = client.get_shell_msg(timeout=5)
        assert reply["parent_header"]["msg_id"] == msg_id, reply
        assert reply["content"]["status"] == "ok", reply
        while True:
            event = client.get_iopub_msg(timeout=5)
            if event["parent_header"].get("msg_id") != msg_id:
                continue
            if event["msg_type"] == "execute_result":
                assert event["content"]["data"]["text/plain"] == "42"
                print("KERNEL_RESULT=42")
            if event["msg_type"] == "status" and event["content"]["execution_state"] == "idle":
                break
finally:
    client.stop_channels()
    thread = manager.kernel.iopub_thread
    async def drain():
        tasks = [task for task in asyncio.all_tasks() if task is not asyncio.current_task()]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    asyncio.run_coroutine_threadsafe(drain(), thread.io_loop.asyncio_loop).result(timeout=3)
    manager.shutdown_kernel()
    loop = ensure_event_loop()
    loop.run_until_complete(loop.shutdown_asyncgens())
    loop.run_until_complete(loop.shutdown_default_executor())
    loop.close()
    zmq.Context.instance().destroy(linger=0)
print("KERNEL_STOPPED",ipykernel.__version__)
`,
  );
  for (const mode of ["complete", "cancel", "restart"]) {
    const spec = prepareSandboxSpawn({
      runtime: "python",
      attemptDir,
      attemptIn,
      attemptTmp,
      attemptOut,
      entrypointLogical: "probe.py",
      scriptArgs: [mode],
      grant: normalizeSandboxGrant({
        requireOsSandbox: true,
        requiredControls: ["fs-ro-inputs", "fs-staging-only", "net-deny", "proc-tree-kill"],
        timeoutMs: 30000,
        maxMemoryMiB: 1024,
        maxProcesses: 16,
      }),
      extraEnv: {
        IPYTHONDIR: attemptTmp,
        JUPYTER_RUNTIME_DIR: attemptTmp,
        USERPROFILE: attemptTmp,
        HOME: attemptTmp,
        PYTHONDONTWRITEBYTECODE: "1",
        PYDEVD_DISABLE_FILE_VALIDATION: "1",
      },
    });
    assert.equal(spec.report.driver, "win-job-appcontainer");
    const run = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      windowsHide: true,
      timeout: 40000,
    });
    let output = "";
    let cancelledAt: number | undefined;
    run.stdout.setEncoding("utf8").on("data", chunk => {
      output += chunk;
      if (mode === "cancel" && cancelledAt === undefined && output.includes("CANCEL_READY")) {
        cancelledAt = performance.now();
        run.stdin.end("cancel\n");
      }
    });
    run.stderr.pipe(process.stderr);
    const [status] = await once(run, "close");
    console.log(output);
    if (mode === "cancel") {
      assert.ok(cancelledAt !== undefined);
      assert.equal(status, 137);
      console.log("Cancellation (ms)", Math.round(performance.now() - cancelledAt));
      continue;
    }
    assert.equal(status, 0);
    assert.match(output, /KERNEL_RESULT=42/);
    assert.match(output, /KERNEL_STOPPED/);
  }
} finally {
  fs.rmSync(attemptDir, { recursive: true, force: true, maxRetries: 5 });
}
