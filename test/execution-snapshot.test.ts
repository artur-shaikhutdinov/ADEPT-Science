import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Project } from "../packages/storage/src/index.ts";
import { captureFrozenSnapshot, ScriptSupervisor } from "../packages/execution/src/index.ts";
import { digest } from "../packages/contracts/src/index.ts";

test("dirty tracked solver and selected untracked input are frozen at launch and survive post-launch edits and restore [US-002][US-042]", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT V02 снимок "));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));

  const ws = path.join(base, "project");
  fs.mkdirSync(ws, { recursive: true });
  spawnSync("git", ["init", ws], { windowsHide: true });
  spawnSync("git", ["-C", ws, "config", "user.name", "Test"], { windowsHide: true });
  spawnSync("git", ["-C", ws, "config", "user.email", "test@example.com"], { windowsHide: true });

  const solverPath = path.join(ws, "solver.py");
  const cleanSolver = "print('CLEAN_COMMITTED')\n";
  fs.writeFileSync(solverPath, cleanSolver);
  spawnSync("git", ["-C", ws, "add", "solver.py"], { windowsHide: true });
  spawnSync("git", ["-C", ws, "commit", "-m", "initial solver"], { windowsHide: true });

  // Edit tracked solver without committing (dirty) and create an untracked input file.
  const dirtySolver =
    [
      "import json, os, pathlib, time",
      "time.sleep(0.35)",
      "inp_dir = pathlib.Path(os.environ['ADEPT_INPUT_DIR'])",
      "out_dir = pathlib.Path(os.environ['ADEPT_OUTPUT_DIR'])",
      "data = json.loads((inp_dir / 'params.json').read_text(encoding='utf-8'))",
      "val = data['value'] * 10",
      "(out_dir / 'result.json').write_text(json.dumps({'computed': val}), encoding='utf-8')",
      "print(f'FROZEN_COMPUTED={val}')",
    ].join("\n") + "\n";
  const untrackedInput = JSON.stringify({ value: 42 }) + "\n";
  fs.writeFileSync(solverPath, dirtySolver);
  fs.writeFileSync(path.join(ws, "params.json"), untrackedInput);

  const expectedSourceHash = digest(Buffer.from(dirtySolver));
  const expectedInputHash = digest(Buffer.from(untrackedInput));

  const project = new Project(ws);
  try {
    const sup = new ScriptSupervisor(project, ws);
    // Reject path traversal outside workspace.
    assert.throws(
      () => captureFrozenSnapshot(project, ws, "../outside.py", []),
      (e: any) => e.failure?.code === "INVALID_REQUEST",
    );

    const started = sup.start({
      attemptId: "freeze-1",
      requestId: "req-freeze-1",
      entrypointPath: "solver.py",
      inputPaths: ["params.json"],
      runtime: "python",
      grant: { timeoutMs: 20_000 },
    });

    assert.equal(started.snapshot.entrypoint.origin, "tracked-dirty");
    assert.equal(started.snapshot.entrypoint.digest, expectedSourceHash);
    assert.equal(started.snapshot.inputs.length, 1);
    assert.equal(started.snapshot.inputs[0].origin, "untracked");
    assert.equal(started.snapshot.inputs[0].digest, expectedInputHash);

    // Immediately overwrite BOTH working-tree files while the script is running.
    fs.writeFileSync(solverPath, "print('MUTATED_AFTER_LAUNCH')\n");
    fs.writeFileSync(path.join(ws, "params.json"), JSON.stringify({ value: 9999 }) + "\n");

    const deadline = Date.now() + 20_000;
    let status = sup.status("freeze-1");
    while ((status.lifecycle === "running" || status.lifecycle === "requested") && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 40));
      status = sup.status("freeze-1");
    }

    assert.equal(status.lifecycle, "completed", JSON.stringify(status));
    const logs = sup.logs("freeze-1", "stdout", 0, 65536);
    assert.match(logs.text, /FROZEN_COMPUTED=420/);
    assert.ok(status.terminal?.outputs?.some(o => o.logicalPath === "result.json"));
    const resultEntry = status.terminal!.outputs!.find(o => o.logicalPath === "result.json")!;
    assert.deepEqual(JSON.parse(project.bytes(resultEntry.digest).toString()), { computed: 420 });

    // Export and restore into a brand-new directory; verify exact frozen bytes and logs survive.
    const archivePath = path.join(base, "portable.json");
    const restoredDir = path.join(base, "restored");
    project.archive(archivePath);
    Project.restore(archivePath, restoredDir);

    const restored = new Project(restoredDir);
    try {
      const rSup = new ScriptSupervisor(restored, restoredDir);
      const rStatus = rSup.status("freeze-1");
      assert.equal(rStatus.snapshot?.entrypoint.digest, expectedSourceHash);
      assert.equal(rStatus.snapshot?.inputs[0].digest, expectedInputHash);
      assert.equal(restored.bytes(expectedSourceHash).toString(), dirtySolver);
      assert.equal(restored.bytes(expectedInputHash).toString(), untrackedInput);
      const rLogs = rSup.logs("freeze-1", "stdout", 0, 65536);
      assert.match(rLogs.text, /FROZEN_COMPUTED=420/);
      assert.equal(rLogs.provisional, false);
    } finally {
      restored.close();
    }
  } finally {
    project.close();
  }
});
