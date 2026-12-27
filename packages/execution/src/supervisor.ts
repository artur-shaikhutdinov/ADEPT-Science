import * as fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  isAttemptFolderName,
  logFailure,
  normalizeSandboxGrant,
  ServiceError,
  validateScriptRunSpec,
  type AttemptLifecycle,
  type AttemptOutcome,
  type FrozenFileEntry,
  type FrozenSnapshot,
  type LogStreamName,
  type SandboxGrant,
  type SandboxReport,
  type ScriptRunSpec,
} from "../../contracts/src/index.ts";
import { replaceFile, type Project } from "../../storage/src/index.ts";
import { endsWithin } from "./ends-within.ts";
import type { GitRunnerOptions } from "./git.ts";
import { identifyChild, isSameProcess, type ProcessIdentity } from "./process-identity.ts";
import { ownRunKey, realProjectDir, runProof } from "./run-proof.ts";
import { assertFullPath, captureFrozenSnapshot, cleanupDirectory, materializeSnapshot } from "./snapshot.ts";
import { prepareSandboxSpawn, probeSandbox } from "./sandbox.ts";
import { resetLinuxProbeCache } from "./sandbox-linux.ts";
import {
  classifyScopedExit,
  killScopeUnit,
  requestScopeKill,
  openScopeGate,
  procCapNote,
  reportForObservation,
  ResourceScopeMonitor,
  type ScopeObservation,
} from "./resource-scope.ts";

const CHUNK_FLUSH_BYTES = 32 * 1024;
/** The longest working directory of a new process on Windows: MAX_PATH without the last backslash and the final zero. */
const WINDOWS_MAX_CWD = 258;
/** How long a cancelled run may take to end by itself before it is killed. */
const CANCEL_GRACE_MS = 2500;

type RuntimeStateFile = {
  attemptId: string;
  pid: number;
  state: "starting" | "running" | "cancelling" | AttemptOutcome;
  startedAt: string;
  finishedAt?: string;
  sandbox: SandboxReport;
  /** Linux systemd scope of the attempt (SEC-06); reconcile kills by unit name, never by a possibly reused PID. */
  scopeUnit?: string;
  /** Tells whether `pid` is still the process of the run. Without it reconcile ends no process by PID. */
  process?: ProcessIdentity;
  /** Shows that this host started the run in this project (see run-proof.ts). Without it reconcile ends nothing. */
  proof?: string;
};

type ActiveAttempt = {
  attemptId: string;
  requestId: string;
  child: ChildProcess;
  pid: number;
  detached: boolean;
  controlViaStdin: boolean;
  state: "running" | "cancelling";
  grant: SandboxGrant;
  sandbox: SandboxReport;
  snapshot: FrozenSnapshot;
  attemptDir: string;
  attemptIn: string;
  attemptOut: string;
  attemptTmp: string;
  stdoutPath: string;
  stderrPath: string;
  stdoutBuf: Buffer[];
  stderrBuf: Buffer[];
  stdoutBufBytes: number;
  stderrBufBytes: number;
  stdoutCommittedBytes: number;
  stderrCommittedBytes: number;
  stdoutChunkIndex: number;
  stderrChunkIndex: number;
  totalOutputBytes: number;
  cancelled: boolean;
  /** Why the run is cancelled, for its terminal event. */
  cancelReason: string;
  limitExceeded?: string;
  /** The host signalled the process tree itself (cancel, timeout, output limit, scope violation). */
  hostKilled: boolean;
  /** The child has closed (its PID may be reused): nothing is signalled and the outcome no longer changes. */
  closed: boolean;
  scopeMonitor?: ResourceScopeMonitor;
  /** The Linux scope that holds every process of the run. */
  scopeUnit?: string;
  timeoutTimer?: NodeJS.Timeout;
  done: Promise<void>;
};

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    if (process.platform === "linux") {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      if (/\) Z /.test(stat)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Attempt IDs with the same key can end up in one folder: Windows and macOS ignore case, and Windows drops dots at the
 * end of a name. IDs of script runs are ASCII, so lower case is enough. The key is the same on every OS, because a
 * project can move to another one.
 */
function attemptFolderKey(attemptId: string): string {
  return attemptId.toLowerCase().replace(/\.+$/, "");
}

function collectOutputFiles(project: Project, outDir: string): FrozenFileEntry[] {
  if (!fs.existsSync(outDir)) return [];
  const entries: FrozenFileEntry[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const item of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, item);
      const stat = fs.lstatSync(full);
      const rel = prefix ? `${prefix}/${item}` : item;
      if (stat.isDirectory()) {
        walk(full, rel);
      } else if (stat.isFile()) {
        const bytes = fs.readFileSync(full);
        const digest = project.put(bytes);
        entries.push({ logicalPath: rel, digest, size: bytes.length, origin: "inline" });
      }
    }
  };
  walk(outDir, "");
  return entries;
}

export class ScriptSupervisor {
  private readonly project: Project;
  private readonly workspaceRoot: string;
  private readonly attemptsRoot: string;
  private readonly runKey: Buffer;
  private readonly gitOptions?: (workspaceRoot: string) => GitRunnerOptions;
  private readonly active = new Map<string, ActiveAttempt>();

  /** `runKey` is the key of the host (see `loadRunKey`). */
  constructor(
    project: Project,
    workspaceRoot?: string,
    runKey: Buffer = ownRunKey,
    gitOptions?: (workspaceRoot: string) => GitRunnerOptions,
  ) {
    this.project = project;
    this.runKey = runKey;
    this.gitOptions = gitOptions;
    this.workspaceRoot = path.resolve(workspaceRoot ?? project.root);
    this.attemptsRoot = path.join(project.dir, "runtime", "attempts");
    fs.mkdirSync(this.attemptsRoot, { recursive: true });
  }

  private stateFilePath(attemptId: string): string {
    return path.join(this.attemptsRoot, attemptId, "state.json");
  }

  private writeStateFile(attemptId: string, state: RuntimeStateFile) {
    const file = this.stateFilePath(attemptId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    replaceFile(file, JSON.stringify(state));
  }

  private proofOf({ attemptId, pid, process, scopeUnit }: RuntimeStateFile): string {
    const { projectId, dir } = this.project;
    const projectDir = realProjectDir(dir);
    return runProof(this.runKey, { projectDir, projectId, attemptId, pid, process, scopeUnit });
  }

  /**
   * Whether the folder of the attempt is really in the project. The attempt ID can come from the journal of somebody else,
   * and a link in the project can lead anywhere.
   */
  private hasOwnFolder(attemptId: string): boolean {
    if (!isAttemptFolderName(attemptId)) return false;
    return [path.dirname(this.attemptsRoot), this.attemptsRoot, path.join(this.attemptsRoot, attemptId)].every(
      place => !fs.lstatSync(place, { throwIfNoEntry: false })?.isSymbolicLink(),
    );
  }

  /** The state in the folder that the attempt ID leads to. It can be of another attempt: see `readStateFile`. */
  private readFolderState(attemptId: string): RuntimeStateFile | null {
    if (!isAttemptFolderName(attemptId)) return null;
    const file = this.stateFilePath(attemptId);
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")) as RuntimeStateFile;
    } catch {
      // Without a process ID there is nothing to end. `reconcile` logs it.
      return null;
    }
  }

  /**
   * The state of this attempt, or null if its folder is gone or holds another attempt. Older builds let a run take over
   * the folder of an attempt whose ID differs only in case, and folders can merge when a project is copied from Linux.
   */
  private readStateFile(attemptId: string): RuntimeStateFile | null {
    const state = this.readFolderState(attemptId);
    return state?.attemptId === attemptId ? state : null;
  }

  /** The output file of the attempt, or null if there is none: the journal and the object store still have the output. */
  private spoolFile(attemptId: string, stream: LogStreamName): string | null {
    if (!this.active.has(attemptId) && !this.readStateFile(attemptId)) return null;
    const file = path.join(this.attemptsRoot, attemptId, `spool.${stream}`);
    return fs.existsSync(file) ? file : null;
  }

  /** Refuses an attempt ID whose folder is, or on another OS would be, the folder of an earlier script run. */
  private assertOwnFolder(attemptId: string) {
    const key = attemptFolderKey(attemptId);
    for (const [other, job] of this.project.jobs) {
      // Attempts without a snapshot are not script runs and have no folder.
      if (!job.snapshot || attemptFolderKey(other) !== key) continue;
      throw new ServiceError(
        "ATTEMPT_ACTIVE",
        `Attempt ID differs from "${other}" only in case or in dots at its end, so both would use one folder; use a new attempt ID`,
        { attemptId, existingAttemptId: other },
      );
    }
    // Win32 drops a single dot at the end of a folder name inside a path, Node does not: the run would start in a folder
    // that does not exist.
    if (process.platform === "win32" && /[^.]\.$/.test(attemptId)) {
      throw new ServiceError("INVALID_REQUEST", "attemptId must not end with a dot on Windows", { attemptId });
    }
    // The run starts in out/. Windows starts no process in a longer path, and the failed start could end the host.
    const excess = path.join(this.attemptsRoot, attemptId, "out").length - WINDOWS_MAX_CWD;
    if (process.platform === "win32" && excess > 0) {
      throw new ServiceError(
        "INVALID_REQUEST",
        `The path of the attempt folder is ${excess} characters too long for Windows; use a shorter attemptId or a project folder with a shorter path`,
        { attemptId },
      );
    }
  }

  hasActive(): boolean {
    return this.active.size > 0;
  }

  reconcile(): string[] {
    const markedUnknown: string[] = [];
    for (const [attemptId, job] of this.project.jobs.entries()) {
      // Only reconcile supervised script attempts (which have a frozen snapshot / runtime state).
      // Leave legacy P0/V-01 oscillator demo attempts untouched so existing transport crash semantics stay exact.
      const rtState = this.readStateFile(attemptId);
      if (!job.snapshot && !rtState) continue;
      if (this.project.terminals.has(attemptId) || this.project.results.has(attemptId)) continue;
      if (this.active.has(attemptId)) continue;

      const started = rtState !== null && rtState.proof === this.proofOf(rtState);
      if (started && rtState.scopeUnit && process.platform === "linux") {
        killScopeUnit(rtState.scopeUnit);
      } else if (started && isProcessAlive(rtState.pid) && isSameProcess(rtState.pid, rtState.process)) {
        try {
          if (process.platform === "win32") {
            spawnSync("taskkill", ["/PID", String(rtState.pid), "/T", "/F"], { windowsHide: true });
          } else {
            try {
              process.kill(-rtState.pid, "SIGKILL");
            } catch {
              process.kill(rtState.pid, "SIGKILL");
            }
          }
        } catch {
          // The process may already have exited; the attempt is marked unknown below either way.
        }
      }

      const ownFolder = this.hasOwnFolder(attemptId);
      if (ownFolder && (rtState || !this.readFolderState(attemptId))) {
        if (!rtState && fs.existsSync(this.stateFilePath(attemptId))) {
          logFailure("RUN_STATE_DAMAGED", this.stateFilePath(attemptId), "a process of this run may still be there");
        }
        const attemptDir = path.join(this.attemptsRoot, attemptId);
        cleanupDirectory(path.join(attemptDir, "in"));
        cleanupDirectory(path.join(attemptDir, "tmp"));
        cleanupDirectory(path.join(attemptDir, "electron-runtime"));
      }

      this.project.commit({
        requestId: `reconcile/${attemptId}/unknown`,
        type: "AttemptTerminal",
        data: {
          attempt: attemptId,
          outcome: "unknown",
          exitCode: null,
          signal: null,
          reason: "Service restarted before attempt completion could be verified; start a new attempt ID to rerun",
          ...(job.sandbox ? { sandbox: job.sandbox } : {}),
        },
      });
      if (ownFolder && rtState) {
        // Without `process` and `proof`, as at the end of a run: the PID may already belong to another program.
        const { process: _process, proof: _proof, ...rest } = rtState;
        this.writeStateFile(attemptId, { ...rest, state: "unknown", finishedAt: new Date().toISOString() });
      }
      markedUnknown.push(attemptId);
    }
    return markedUnknown;
  }

  private flushStream(run: ActiveAttempt, stream: LogStreamName, force = false) {
    const bufs = stream === "stdout" ? run.stdoutBuf : run.stderrBuf;
    const pendingBytes = stream === "stdout" ? run.stdoutBufBytes : run.stderrBufBytes;
    if (!pendingBytes || (!force && pendingBytes < CHUNK_FLUSH_BYTES)) return;

    const merged = Buffer.concat(bufs);
    if (stream === "stdout") {
      run.stdoutBuf = [];
      run.stdoutBufBytes = 0;
    } else {
      run.stderrBuf = [];
      run.stderrBufBytes = 0;
    }
    const chunkIndex = stream === "stdout" ? run.stdoutChunkIndex++ : run.stderrChunkIndex++;
    const byteOffset = stream === "stdout" ? run.stdoutCommittedBytes : run.stderrCommittedBytes;
    if (stream === "stdout") run.stdoutCommittedBytes += merged.length;
    else run.stderrCommittedBytes += merged.length;

    const hash = this.project.put(merged);
    this.project.commit({
      requestId: `chunk/${run.attemptId}/${stream}/${chunkIndex}`,
      type: "AttemptChunkCommitted",
      data: {
        attempt: run.attemptId,
        stream,
        chunkIndex,
        byteOffset,
        byteLength: merged.length,
        digest: hash,
      },
    });
  }

  /** With `wait` false a forced kill does not wait for systemd, which can take seconds for each run. */
  private terminateTree(run: ActiveAttempt, force = false, wait = true) {
    if (run.closed) return;
    run.hostKilled = true;
    if (run.controlViaStdin) {
      try {
        if (run.child.stdin && !run.child.stdin.destroyed) {
          run.child.stdin.write("cancel\n");
          run.child.stdin.end();
        }
      } catch {
        // The stdin pipe may already be closed; with force the process is killed below.
      }
      if (force && run.pid && isProcessAlive(run.pid)) {
        try {
          run.child.kill("SIGKILL");
        } catch {
          // The process may already have exited.
        }
      }
      return;
    }
    this.signalChild(run, force ? "SIGKILL" : "SIGTERM");
    // A bwrap that is killed while it sets up the sandbox can leave a process in a session of its own, which the signal
    // to the process group does not reach. The scope still holds it.
    if (force && run.scopeUnit) (wait ? killScopeUnit : requestScopeKill)(run.scopeUnit);
  }

  private signalChild(run: ActiveAttempt, sig: NodeJS.Signals) {
    if (run.detached && process.platform !== "win32" && run.pid) {
      try {
        process.kill(-run.pid, sig);
        return;
      } catch {
        // No such process group: fall back to killing the child below.
      }
    }
    try {
      run.child.kill(sig);
    } catch {
      // The process may already have exited.
    }
  }

  start(rawSpec: ScriptRunSpec, workspaceOverride?: string) {
    this.project.assertHealthy();
    const spec = validateScriptRunSpec(rawSpec);
    const grant = normalizeSandboxGrant(spec.grant);
    if (workspaceOverride !== undefined) assertFullPath("workspaceRoot", workspaceOverride);
    const wsRoot = path.resolve(workspaceOverride ?? this.workspaceRoot);

    // Guard against silently relaunching an uncertain, active, or previously used attempt ID.
    const existingTerminal = this.project.terminals.get(spec.attemptId);
    if (existingTerminal?.outcome === "unknown") {
      throw new ServiceError(
        "ATTEMPT_UNCERTAIN",
        "Attempt has unknown outcome and cannot be silently relaunched; use a new attempt ID",
        { attemptId: spec.attemptId, terminal: existingTerminal },
      );
    }
    if (this.active.has(spec.attemptId)) {
      throw new ServiceError("ATTEMPT_ACTIVE", "Attempt is already running", {
        attemptId: spec.attemptId,
      });
    }
    if (this.project.jobs.has(spec.attemptId)) {
      throw new ServiceError("ATTEMPT_ACTIVE", "Attempt ID already exists in project history; use a new attempt ID", {
        attemptId: spec.attemptId,
        outcome: existingTerminal?.outcome ?? "incomplete",
      });
    }

    this.assertOwnFolder(spec.attemptId);
    // The attempt is new, so an event with this request ID is of another command. The commit below would refuse it too,
    // but only after the attempt folder and the inputs are on disk.
    if (this.project.hasRequest(spec.requestId)) {
      throw new ServiceError("REQUEST_ID_REUSED", "Request identity conflict for " + spec.requestId);
    }

    // 1. Freeze edited source and selected untracked inputs into CAS BEFORE committing RunRequested.
    const snapshot = captureFrozenSnapshot(
      this.project,
      wsRoot,
      spec.entrypointPath,
      spec.inputPaths ?? [],
      this.gitOptions?.(wsRoot),
    );

    const attemptDir = path.join(this.attemptsRoot, spec.attemptId);
    const attemptIn = path.join(attemptDir, "in");
    const attemptOut = path.join(attemptDir, "out");
    const attemptTmp = path.join(attemptDir, "tmp");
    cleanupDirectory(attemptDir);
    fs.mkdirSync(attemptIn, { recursive: true });
    fs.mkdirSync(attemptOut, { recursive: true });
    fs.mkdirSync(attemptTmp, { recursive: true });

    // 2. Prepare sandbox spawn (fails closed with SANDBOX_DENIED if required OS sandbox is unavailable).
    let spawnSpec;
    try {
      spawnSpec = prepareSandboxSpawn({
        runtime: spec.runtime ?? "python",
        entrypointLogical: snapshot.entrypoint.logicalPath,
        scriptArgs: spec.args ?? [],
        attemptDir,
        attemptIn,
        attemptOut,
        attemptTmp,
        grant,
        attemptTag: spec.attemptId,
      });
    } catch (error) {
      cleanupDirectory(attemptDir);
      throw error;
    }

    // 3. Materialize frozen inputs strictly from CAS (read-only) before launch.
    materializeSnapshot(this.project, snapshot, attemptIn);

    const targetHash = this.project.json(snapshot);
    const environmentHash = this.project.json({
      runtime: spawnSpec.runtimeInfo,
      platform: process.platform,
      arch: process.arch,
      sandbox: spawnSpec.report,
    });

    // 4. Commit RunRequested intent with stable attemptId before spawning child process.
    const intentEvent = this.project.commit({
      requestId: spec.requestId,
      type: "RunRequested",
      data: {
        attempt: spec.attemptId,
        target: targetHash,
        source: snapshot.entrypoint.digest,
        environment: environmentHash,
        snapshot,
        grant,
        sandbox: spawnSpec.report,
        runtime: spec.runtime ?? "python",
      },
    });

    const stdoutPath = path.join(attemptDir, "spool.stdout");
    const stderrPath = path.join(attemptDir, "spool.stderr");
    fs.writeFileSync(stdoutPath, "");
    fs.writeFileSync(stderrPath, "");

    const startedAt = new Date().toISOString();
    const writeStarted = (state: RuntimeStateFile) =>
      this.writeStateFile(spec.attemptId, { ...state, proof: this.proofOf(state) });
    writeStarted({
      attemptId: spec.attemptId,
      pid: 0,
      state: "starting",
      startedAt,
      sandbox: spawnSpec.report,
      ...(spawnSpec.resourceScope ? { scopeUnit: spawnSpec.resourceScope.unit } : {}),
    });

    const spawnedFrom = Date.now();
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: spawnSpec.cwd,
      env: spawnSpec.env,
      detached: spawnSpec.detached,
      stdio: [
        spawnSpec.controlViaStdin ? "pipe" : "ignore",
        "pipe",
        "pipe",
        ...(spawnSpec.resourceScope ? (["pipe"] as const) : []),
      ],
      windowsHide: true,
    });

    const pid = child.pid || 0;
    const identity = identifyChild(pid, spawnedFrom);
    writeStarted({
      attemptId: spec.attemptId,
      pid,
      state: "running",
      startedAt,
      sandbox: spawnSpec.report,
      ...(spawnSpec.resourceScope ? { scopeUnit: spawnSpec.resourceScope.unit } : {}),
      ...(identity ? { process: identity } : {}),
    });

    let resolveDone!: () => void;
    const done = new Promise<void>(resolve => {
      resolveDone = resolve;
    });

    const run: ActiveAttempt = {
      attemptId: spec.attemptId,
      requestId: spec.requestId,
      child,
      pid,
      detached: spawnSpec.detached,
      controlViaStdin: spawnSpec.controlViaStdin,
      state: "running",
      grant,
      sandbox: spawnSpec.report,
      snapshot,
      attemptDir,
      attemptIn,
      attemptOut,
      attemptTmp,
      stdoutPath,
      stderrPath,
      stdoutBuf: [],
      stderrBuf: [],
      stdoutBufBytes: 0,
      stderrBufBytes: 0,
      stdoutCommittedBytes: 0,
      stderrCommittedBytes: 0,
      stdoutChunkIndex: 0,
      stderrChunkIndex: 0,
      totalOutputBytes: 0,
      cancelled: false,
      cancelReason: "Cancelled by client request",
      hostKilled: false,
      closed: false,
      done,
    };
    if (spawnSpec.resourceScope) {
      run.scopeUnit = spawnSpec.resourceScope.unit;
      // A scope that cannot be confirmed (or with limits other than the grant's) never gets to start bwrap.
      run.scopeMonitor = new ResourceScopeMonitor(spawnSpec.resourceScope, {
        onViolation: () => this.terminateTree(run, true),
        onConfirmed: () => openScopeGate(child),
        isChildAlive: () => !run.closed && isProcessAlive(pid),
      });
    }
    this.active.set(spec.attemptId, run);

    const onOutput = (stream: LogStreamName, chunk: Buffer) => {
      if (run.limitExceeded === "output-limit") return;
      const remaining = run.grant.maxOutputBytes - run.totalOutputBytes;
      if (remaining <= 0) {
        run.limitExceeded = "output-limit";
        this.terminateTree(run, true);
        return;
      }
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      run.totalOutputBytes += slice.length;
      const targetFile = stream === "stdout" ? run.stdoutPath : run.stderrPath;
      fs.appendFileSync(targetFile, slice);
      if (stream === "stdout") {
        run.stdoutBuf.push(slice);
        run.stdoutBufBytes += slice.length;
      } else {
        run.stderrBuf.push(slice);
        run.stderrBufBytes += slice.length;
      }
      try {
        this.flushStream(run, stream, false);
      } catch {
        // The chunk cannot be committed (the project is unhealthy) and is dropped; the run goes on and its terminal
        // event records the outcome.
      }
      if (chunk.length > remaining) {
        run.limitExceeded = "output-limit";
        this.terminateTree(run, true);
      }
    };

    child.stdout?.on("data", (d: Buffer) => onOutput("stdout", d));
    child.stderr?.on("data", (d: Buffer) => {
      const bytes = run.scopeMonitor ? run.scopeMonitor.filterStderr(d) : d;
      if (bytes.length) onOutput("stderr", bytes);
    });
    // The pipe only takes the word to cancel. A helper that has ended needs none.
    child.stdin?.on("error", () => {});

    // Watchdog timeout (slightly above helper timeout on Windows so helper reports 124 cleanly first).
    const watchdogMs = run.grant.timeoutMs + (process.platform === "win32" ? 1500 : 0);
    run.timeoutTimer = setTimeout(() => {
      if (!run.cancelled && !run.limitExceeded) {
        run.limitExceeded = "timeout";
        this.terminateTree(run, false);
        setTimeout(() => {
          if (this.active.has(run.attemptId)) this.terminateTree(run, true);
        }, 1500).unref();
      }
    }, watchdogMs);
    run.timeoutTimer.unref();

    let finalized = false;
    const finalize = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      spawnErr?: Error,
      observation?: ScopeObservation,
    ) => {
      if (finalized) return;
      finalized = true;
      if (run.timeoutTimer) clearTimeout(run.timeoutTimer);
      try {
        this.flushStream(run, "stdout", true);
        this.flushStream(run, "stderr", true);
      } catch {
        // The terminal event below records the outcome even if the last chunks cannot be committed.
      }

      let outputs: FrozenFileEntry[] = [];
      let outcome: AttemptOutcome = "failed";
      let reason = "";
      let limitExceeded = run.limitExceeded;
      const sandbox = reportForObservation(run.sandbox, observation);
      // Something changed since the probe: do not let the next run rely on the cached result.
      if (sandbox !== run.sandbox) resetLinuxProbeCache();
      const scoped = observation
        ? classifyScopedExit({
            exitCode,
            signal,
            hostKilled: run.hostKilled,
            observation,
            maxMemoryMiB: run.grant.maxMemoryMiB,
            maxProcesses: run.grant.maxProcesses,
          })
        : null;

      if (spawnErr) {
        outcome = "failed";
        reason = "Spawn failed: " + spawnErr.message;
      } else if (run.cancelled || (!limitExceeded && process.platform === "win32" && exitCode === 137)) {
        outcome = "cancelled";
        reason = run.cancelReason;
      } else if (limitExceeded) {
        outcome = "failed";
        reason = "Resource limit exceeded: " + limitExceeded;
        if (observation?.pidsMaxHits) reason += "; " + procCapNote(observation, run.grant.maxProcesses);
      } else if (process.platform === "win32" && exitCode === 124) {
        outcome = "failed";
        limitExceeded = "timeout";
        reason = "Resource limit exceeded: timeout";
      } else if (scoped && scoped.kind !== "proc-cap-warning") {
        outcome = "failed";
        reason = scoped.reason;
        if (scoped.kind === "mem-limit" || scoped.kind === "proc-limit") limitExceeded = scoped.kind;
      } else if (exitCode === 0 && !signal) {
        outcome = "completed";
        reason = scoped?.kind === "proc-cap-warning" ? "Exited cleanly; " + scoped.note : "Exited cleanly";
        try {
          outputs = collectOutputFiles(this.project, run.attemptOut);
        } catch (err) {
          outcome = "failed";
          reason = "Failed to capture outputs: " + (err as Error).message;
        }
      } else {
        outcome = "failed";
        reason = signal ? `Terminated by signal ${signal}` : `Exited with status ${exitCode}`;
      }

      try {
        if (!this.project.terminals.has(run.attemptId)) {
          this.project.commit({
            requestId: `terminal/${run.attemptId}`,
            type: "AttemptTerminal",
            data: {
              attempt: run.attemptId,
              outcome,
              exitCode,
              signal,
              reason,
              ...(limitExceeded ? { limitExceeded } : {}),
              sandbox,
              ...(outputs.length ? { outputs } : {}),
            },
          });
        }
      } catch {
        // The project is unhealthy (for example a full disk); a run without a terminal event is recovered as unknown.
      }

      cleanupDirectory(run.attemptIn);
      cleanupDirectory(run.attemptTmp);
      cleanupDirectory(path.join(run.attemptDir, "electron-runtime"));
      cleanupDirectory(run.attemptOut);

      // Without `process` and `proof`: the child has ended, so its PID may already belong to another program.
      this.writeStateFile(run.attemptId, {
        attemptId: run.attemptId,
        pid: run.pid,
        state: outcome,
        startedAt,
        finishedAt: new Date().toISOString(),
        sandbox,
        ...(spawnSpec.resourceScope ? { scopeUnit: spawnSpec.resourceScope.unit } : {}),
      });

      this.active.delete(run.attemptId);
      resolveDone();
    };

    const markClosed = () => {
      run.closed = true;
      if (run.timeoutTimer) clearTimeout(run.timeoutTimer);
    };
    // Ends the scope monitor once; its observation goes into the terminal record.
    const finishScope = (): ScopeObservation | undefined => {
      const scope = run.scopeMonitor?.finish();
      if (scope?.leftover.length) onOutput("stderr", scope.leftover);
      return scope?.observation;
    };
    child.on("error", err => {
      // Also emitted when a signal cannot be sent; only a failed spawn has no PID.
      if (!child.pid) markClosed();
      finalize(null, null, err, finishScope());
    });
    child.on("close", (code, sig) => {
      markClosed();
      finalize(code, sig, undefined, finishScope());
    });

    return {
      attemptId: spec.attemptId,
      seq: intentEvent.seq,
      lifecycle: "running" as AttemptLifecycle,
      pid,
      snapshot,
      grant,
      sandbox: spawnSpec.report,
    };
  }

  async cancel(attemptId: string) {
    this.project.assertHealthy();
    const run = this.active.get(attemptId);
    if (!run) {
      if (this.project.jobs.has(attemptId)) return this.status(attemptId);
      throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown attempt: " + attemptId);
    }
    run.cancelled = true;
    run.state = "cancelling";
    const rt = this.readStateFile(attemptId);
    if (rt) this.writeStateFile(attemptId, { ...rt, state: "cancelling" });

    this.terminateTree(run, false);
    if (!(await endsWithin(run.done, CANCEL_GRACE_MS))) {
      this.terminateTree(run, true);
      if (!(await endsWithin(run.done, 5000))) {
        throw new ServiceError("CANCEL_BLOCKED", "Process tree did not exit after SIGKILL", {
          attemptId,
          pid: run.pid,
          lifecycle: "cancelling",
        });
      }
    }
    return this.status(attemptId);
  }

  /**
   * Cancels every active run because the host stops, and waits for their terminal events until `deadline`
   * (`performance.now()` time). A run that the host is already ending (cancelled by a client, over a limit) keeps its own
   * reason. It never throws: a run that does not end in time gets no terminal event here, and the next `reconcile()`
   * marks it unknown.
   */
  async cancelAllForHostStop(deadline: number): Promise<void> {
    const runs = [...this.active.values()];
    for (const run of runs) {
      if (run.hostKilled) continue;
      run.cancelled = true;
      run.cancelReason = "Cancelled because the host stopped";
      run.state = "cancelling";
      this.terminateTree(run, false);
    }
    const ended = Promise.all(runs.map(run => run.done));
    if (await endsWithin(ended, Math.min(CANCEL_GRACE_MS, deadline - performance.now()))) return;
    for (const run of this.active.values()) this.terminateTree(run, true, false);
    await endsWithin(ended, deadline - performance.now());
  }

  status(attemptId: string) {
    this.project.assertHealthy();
    const job = this.project.jobs.get(attemptId);
    if (!job) throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown attempt: " + attemptId);
    const active = this.active.get(attemptId);
    const terminal = this.project.terminals.get(attemptId) ?? null;
    const result = this.project.results.get(attemptId) ?? null;
    const chunks = this.project.chunks.get(attemptId) ?? [];

    let lifecycle: AttemptLifecycle;
    if (active) lifecycle = active.state;
    else if (terminal) lifecycle = terminal.outcome;
    else if (result) lifecycle = "completed";
    else lifecycle = "requested";

    const stdoutPath = this.spoolFile(attemptId, "stdout");
    const stderrPath = this.spoolFile(attemptId, "stderr");
    const stdoutCommitted = chunks.filter(c => c.stream === "stdout").reduce((s, c) => s + c.byteLength, 0);
    const stderrCommitted = chunks.filter(c => c.stream === "stderr").reduce((s, c) => s + c.byteLength, 0);
    const stdoutBytes = stdoutPath ? Math.max(fs.statSync(stdoutPath).size, stdoutCommitted) : stdoutCommitted;
    const stderrBytes = stderrPath ? Math.max(fs.statSync(stderrPath).size, stderrCommitted) : stderrCommitted;

    return {
      attemptId,
      lifecycle,
      pid: active?.pid ?? null,
      target: job.target,
      source: job.source,
      environment: job.environment,
      snapshot: job.snapshot ?? null,
      grant: job.grant ?? null,
      sandbox: terminal?.sandbox ?? job.sandbox ?? null,
      terminal,
      stdoutBytes,
      stderrBytes,
      stdoutCommittedBytes: stdoutCommitted,
      stderrCommittedBytes: stderrCommitted,
      chunkCount: chunks.length,
    };
  }

  logs(attemptId: string, stream: LogStreamName = "stdout", byteOffset = 0, maxBytes = 65_536) {
    this.project.assertHealthy();
    if (!this.project.jobs.has(attemptId)) {
      throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown attempt: " + attemptId);
    }
    if (stream !== "stdout" && stream !== "stderr") {
      throw new ServiceError("INVALID_REQUEST", "Stream must be stdout or stderr");
    }
    if (!Number.isSafeInteger(byteOffset) || byteOffset < 0) {
      throw new ServiceError("INVALID_REQUEST", "Invalid byteOffset");
    }
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024) {
      throw new ServiceError("INVALID_REQUEST", "Invalid maxBytes");
    }

    const chunks = (this.project.chunks.get(attemptId) ?? []).filter(c => c.stream === stream);
    const committedBytes = chunks.reduce((s, c) => s + c.byteLength, 0);
    const spoolPath = this.spoolFile(attemptId, stream);

    if (spoolPath) {
      const totalBytes = fs.statSync(spoolPath).size;
      const toRead = Math.min(maxBytes, Math.max(0, totalBytes - byteOffset));
      const buf = Buffer.alloc(toRead);
      if (toRead > 0) {
        const fd = fs.openSync(spoolPath, "r");
        try {
          fs.readSync(fd, buf, 0, toRead, byteOffset);
        } finally {
          fs.closeSync(fd);
        }
      }
      const nextOffset = byteOffset + toRead;
      return {
        attemptId,
        stream,
        byteOffset,
        nextOffset,
        totalBytes,
        committedBytes,
        provisional: nextOffset > committedBytes,
        text: buf.toString("utf8"),
      };
    }

    // Restored, cleaned-up or overwritten attempt: reconstruct exact byte slice from CAS-backed committed chunks.
    const parts: Buffer[] = [];
    let collected = 0;
    const endTarget = byteOffset + maxBytes;
    for (const c of chunks) {
      const cStart = c.byteOffset;
      const cEnd = c.byteOffset + c.byteLength;
      if (cEnd <= byteOffset) continue;
      if (cStart >= endTarget) break;
      const raw = this.project.bytes(c.digest);
      const sliceStart = Math.max(0, byteOffset - cStart);
      const sliceEnd = Math.min(raw.length, endTarget - cStart);
      const piece = raw.subarray(sliceStart, sliceEnd);
      parts.push(piece);
      collected += piece.length;
    }
    const merged = Buffer.concat(parts);
    return {
      attemptId,
      stream,
      byteOffset,
      nextOffset: byteOffset + collected,
      totalBytes: committedBytes,
      committedBytes,
      provisional: false,
      text: merged.toString("utf8"),
    };
  }

  probe() {
    return probeSandbox();
  }
}
