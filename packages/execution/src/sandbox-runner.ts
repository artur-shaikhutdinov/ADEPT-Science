import * as fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  normalizeSandboxGrant,
  type SandboxGrant,
  type SandboxReport,
  type ScriptRuntime,
} from "../../contracts/src/index.ts";
import { prepareSandboxSpawn, probeSandbox, type SandboxSpawnSpec } from "./sandbox.ts";
import { resetLinuxProbeCache } from "./sandbox-linux.ts";
import {
  classifyScopedExit,
  killScopeUnit,
  openScopeGate,
  reportForObservation,
  ResourceScopeMonitor,
} from "./resource-scope.ts";
import { cleanupDirectory } from "./snapshot.ts";
import { isProcessAlive } from "./supervisor.ts";

export type SandboxedScriptRunOptions = {
  runtime: ScriptRuntime;
  source: string;
  inputJson: unknown;
  stagingRoot: string;
  entrypointName?: string;
  grant?: Partial<SandboxGrant>;
  extraEnv?: Record<string, string>;
};

export type SandboxedScriptRunResult = {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  outputLimitExceeded: boolean;
  /** Linux resource scope (SEC-06): the cgroup confirmed that the run hit its memory or process cap. */
  limitExceeded?: "mem-limit" | "proc-limit";
  /** The resource scope failed, or the run was stopped at a limit or killed: it is invalid whatever its exit code. */
  resourceFailed?: true;
  /** Explains a scope outcome: the limit hit, a scope that failed, or a process cap reached by a clean exit. */
  resourceNote?: string;
  sandbox: SandboxReport;
  runtimeInfo: { runtime: ScriptRuntime; exe: string; version: string };
};

/** Why a one-shot run's output must not be used, or null when the run is valid. */
export function sandboxedRunError(
  res: Pick<
    SandboxedScriptRunResult,
    "exitCode" | "timedOut" | "outputLimitExceeded" | "resourceFailed" | "limitExceeded" | "resourceNote"
  >,
): string | null {
  if (res.timedOut) return "Timed out in OS sandbox";
  if (res.outputLimitExceeded) return "Exceeded output limit in OS sandbox";
  // Outside the confirmed caps, or with a process killed by the OOM killer: invalid even if it exited 0.
  if (res.resourceFailed) return res.resourceNote ?? "Sandbox resource limits failed";
  if (res.exitCode !== 0) return res.resourceNote ?? `Exited with code ${res.exitCode}`;
  return null;
}

export async function runSandboxedScriptOnce(opts: SandboxedScriptRunOptions): Promise<SandboxedScriptRunResult> {
  const grant = normalizeSandboxGrant({
    network: "deny",
    timeoutMs: 30_000,
    maxMemoryMiB: 1024,
    maxProcesses: 64,
    maxOutputBytes: 4 * 1024 * 1024,
    allowEnv: [],
    requireOsSandbox: true,
    ...(opts.grant ?? {}),
  });

  const runDir = path.join(opts.stagingRoot, `run-${randomUUID().slice(0, 12)}`);
  const attemptIn = path.join(runDir, "in");
  const attemptOut = path.join(runDir, "out");
  const attemptTmp = path.join(runDir, "tmp");
  fs.mkdirSync(attemptIn, { recursive: true });
  fs.mkdirSync(attemptOut, { recursive: true });
  fs.mkdirSync(attemptTmp, { recursive: true });

  const ext = opts.runtime === "node" ? ".mjs" : ".py";
  const entrypointLogical = opts.entrypointName || `entrypoint${ext}`;
  const inputFileName = "input.json";
  fs.writeFileSync(path.join(attemptIn, entrypointLogical), opts.source, "utf8");
  fs.writeFileSync(path.join(attemptIn, inputFileName), JSON.stringify(opts.inputJson ?? {}), "utf8");

  // Resolve container-appropriate input.json path (Linux bwrap mounts attemptIn at /work/in)
  const containerInputPath =
    process.platform === "linux" && probeSandbox().driver === "bwrap"
      ? `/work/in/${inputFileName}`
      : path.join(attemptIn, inputFileName);

  try {
    const spec = prepareSandboxSpawn({
      runtime: opts.runtime,
      entrypointLogical,
      scriptArgs: [containerInputPath],
      attemptDir: runDir,
      attemptIn,
      attemptOut,
      attemptTmp,
      grant,
      extraEnv: {
        ...(opts.extraEnv ?? {}),
        ADEPT_INPUT_JSON: containerInputPath,
      },
    });
    return await executeSandboxedOnce(spec, grant);
  } finally {
    cleanupDirectory(runDir);
  }
}

export function executeSandboxedOnce<T extends ScriptRuntime | "lean" | "julia" | "r">(
  spec: SandboxSpawnSpec & { runtimeInfo: { runtime: T; exe: string; version: string } },
  grant: SandboxGrant,
  signal?: AbortSignal,
  observeStdout?: (bytes: Buffer) => void,
  streaming?: { liveMode?: boolean; onResetTimer?: (reset: () => void) => void },
) {
  signal?.throwIfAborted();
  return new Promise<Omit<SandboxedScriptRunResult, "runtimeInfo"> & { runtimeInfo: typeof spec.runtimeInfo }>(
    (resolve, reject) => {
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        detached: spec.detached,
        windowsHide: true,
        stdio: [
          spec.controlViaStdin ? "pipe" : "ignore",
          "pipe",
          "pipe",
          ...(spec.resourceScope ? (["pipe"] as const) : []),
        ],
      });
      let hostKilled = false;

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalBytes = 0;
      let timedOut = false;
      let outputLimitExceeded = false;
      let settled = false;

      const killTree = () => {
        // After the close the PID may belong to another process.
        if (settled) return;
        hostKilled = true;
        try {
          if (spec.controlViaStdin && child.stdin && !child.stdin.destroyed) {
            child.stdin.write("KILL\n");
            child.stdin.end();
          }
        } catch {
          // The stdin pipe may already be closed; the process is killed below in any case.
        }
        if (child.pid && child.pid > 0) {
          try {
            if (process.platform === "win32") {
              spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
                windowsHide: true,
                stdio: "ignore",
                timeout: 3000,
              });
            } else if (spec.detached) {
              process.kill(-child.pid, "SIGKILL");
            } else {
              process.kill(child.pid, "SIGKILL");
            }
          } catch {
            // The process may already have exited; the exit handler settles the run.
          }
        }
        // A process outside the process group, as in ScriptSupervisor.terminateTree().
        if (spec.resourceScope) killScopeUnit(spec.resourceScope.unit);
      };

      const scopeMonitor = spec.resourceScope
        ? new ResourceScopeMonitor(spec.resourceScope, {
            onViolation: () => killTree(),
            onConfirmed: () => openScopeGate(child),
            isChildAlive: () => !settled && isProcessAlive(child.pid ?? 0),
          })
        : null;

      signal?.addEventListener("abort", killTree, { once: true });
      let timer = setTimeout(() => {
        timedOut = true;
        killTree();
      }, grant.timeoutMs);
      if (streaming?.onResetTimer) {
        streaming.onResetTimer(() => {
          if (settled) return;
          clearTimeout(timer);
          timer = setTimeout(() => {
            timedOut = true;
            killTree();
          }, grant.timeoutMs);
        });
      }

      const onChunk = (target: Buffer[], chunk: Buffer) => {
        if (streaming?.liveMode && target === stdoutChunks) {
          observeStdout?.(chunk);
          return;
        }
        if (outputLimitExceeded) return;
        totalBytes += chunk.length;
        if (totalBytes > grant.maxOutputBytes) {
          outputLimitExceeded = true;
          killTree();
          return;
        }
        target.push(chunk);
        if (target === stdoutChunks) observeStdout?.(chunk);
      };

      child.stdout?.on("data", (c: Buffer) => onChunk(stdoutChunks, c));
      child.stderr?.on("data", (c: Buffer) => {
        const bytes = scopeMonitor ? scopeMonitor.filterStderr(c) : c;
        if (bytes.length) onChunk(stderrChunks, bytes);
      });

      child.on("error", err => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", killTree);
        clearTimeout(timer);
        scopeMonitor?.finish();
        reject(err);
      });

      child.on("close", (code, sig) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", killTree);
        clearTimeout(timer);
        const scope = scopeMonitor?.finish();
        if (scope?.leftover.length) onChunk(stderrChunks, scope.leftover);
        const verdict =
          scope && !timedOut && !outputLimitExceeded
            ? classifyScopedExit({
                exitCode: code,
                signal: sig,
                hostKilled: hostKilled && !scope.observation.violation,
                observation: scope.observation,
                maxMemoryMiB: grant.maxMemoryMiB,
                maxProcesses: grant.maxProcesses,
              })
            : null;
        const sandbox = reportForObservation(spec.report, scope?.observation);
        if (sandbox !== spec.report) resetLinuxProbeCache();
        if (signal?.aborted) return reject(signal.reason);
        resolve({
          stdout: Buffer.concat(stdoutChunks),
          stderr: Buffer.concat(stderrChunks),
          exitCode: code,
          signal: sig,
          timedOut,
          outputLimitExceeded,
          ...(verdict?.kind === "mem-limit" || verdict?.kind === "proc-limit" ? { limitExceeded: verdict.kind } : {}),
          ...(verdict && verdict.kind !== "proc-cap-warning" ? { resourceFailed: true as const } : {}),
          ...(verdict ? { resourceNote: verdict.kind === "proc-cap-warning" ? verdict.note : verdict.reason } : {}),
          sandbox,
          runtimeInfo: spec.runtimeInfo,
        });
      });
    },
  );
}
