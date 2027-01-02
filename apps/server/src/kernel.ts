import { LiveKernel, LiveKernelLimitError } from "../../../packages/execution/src/live-kernel.ts";
import type { KernelSession } from "../../../packages/contracts/src/index.ts";
import {
  nativeEnvironment,
  nativeProfileByDigest,
  runNativeCells,
} from "../../../packages/execution/src/native-cells.ts";
import path from "node:path";
import fs from "node:fs";
import { runLeanCells } from "../../../packages/execution/src/lean.ts";
import { isMathlibCached } from "../../../packages/execution/src/mathlib.ts";
import { fileDigest } from "../../../packages/execution/src/archives.ts";
import { version as leanVersion } from "../../../packages/execution/src/lean-install.ts";
import { kernelFolder, kernelProfile, lockFileDigest, python } from "../../../packages/execution/src/kernel-install.ts";

import { randomUUID } from "node:crypto";
import { notebookVersionSchema, notebookLimit } from "../../../packages/contracts/src/index.ts";
import { runPythonCells, notebookRows, KernelFault } from "../../../packages/execution/src/python-cells.ts";
import {
  canonical,
  digest,
  inspectNotebook,
  ServiceError,
  type NotebookBatch,
  snapshotCheck,
  snapshotDifferences,
  insertParameter,
  type WidgetControl,
  widgetControl,
  parameterSource,
  type NotebookRun,
  type NotebookEnvironment,
  appFile,
  batchSchema,
  kernelExitSchema,
} from "../../../packages/contracts/src/index.ts";
import type { Project } from "../../../packages/storage/src/index.ts";
import { history } from "./notebooks.ts";

type Active = {
  progress?: NotebookRun["progress"];
  controller: AbortController;
  runId: string;
  finished: Promise<void>;
  detached: boolean;
};
const runs = new WeakMap<Project, Active>();
type Memory = {
  session: KernelSession;
  channel: LiveKernel;
  controller: AbortController;
  finished: Promise<void>;
  revisions: Map<string, { position: number; revision: string; id?: string }>;
};
const memories = new WeakMap<Project, Memory>();
export function kernelSession(p: Project) {
  const m = memories.get(p);
  return m ? { ...m.session } : null;
}
export const kernelBusy = (p: Project) => runs.has(p) || memories.has(p);
export function notebookRuns(p: Project, versionId: string): NotebookRun[] {
  const results = new Map<string, NotebookRun>();
  for (const e of p.events) {
    if (e.type === "NotebookBatchStarted" && e.data.versionId === versionId) {
      results.set(e.eventId, {
        ...batchSchema.parse(e.data),
        runId: e.eventId,
        outcome: runs.get(p)?.runId === e.eventId ? "running" : "interrupted",
      });
    }
    if (e.type === "NotebookBatchEnded") {
      const exit = kernelExitSchema.parse(e.data);
      const item = results.get(exit.runId);
      if (item) Object.assign(item, exit);
    }
  }
  return [...results.values()].reverse();
}
// Materialize one run only. Preserve imported code and metadata in the original revision.
export function captureRun(
  p: Project,
  versionId: string,
  runId: string,
  requestId: string,
  name?: string,
  parameter?: { position: number; widget: WidgetControl },
) {
  p.assertHealthy();
  const run = notebookRuns(p, versionId).find(r => r.runId === runId);
  const versions = history(p);
  const version = versions.find(v => v.eventId === versionId);
  if (!version || run?.live || !run?.reportDigest || !["failed", "completed"].includes(run.outcome))
    throw new ServiceError("INVALID_REQUEST", "No recorded outputs for this revision");
  const previous = p.events.find(e => e.requestId === requestId);
  if (previous) {
    const saved = versions.find(v => v.eventId === previous.eventId);
    const origin = saved?.parameterOrigin;
    if (
      !saved ||
      saved.snapshotName !== name ||
      (parameter
        ? !origin ||
          origin.runId !== runId ||
          origin.position !== parameter.position ||
          canonical(origin.widget) !== canonical(parameter.widget)
        : saved.capturedRunId !== runId)
    )
      throw new ServiceError("REQUEST_ID_REUSED", "Different notebook capture");
    return saved;
  }
  if (p.objectByteLength(run.reportDigest) > 8388608 || p.objectByteLength(version.digest) !== version.size)
    throw new ServiceError("INVALID_REQUEST", "Invalid notebook size");
  if (parameter) {
    const { position, widget } = parameter;
    const recorded = notebookRun(p, versionId, runId).controls?.find(
      c => c.position === position && c.widget.variable === widget.variable,
    );
    if (
      !name ||
      !run.profileDigest ||
      (run.engine ?? "python") !== "python" ||
      run.outcome !== "completed" ||
      !recorded ||
      canonical({ ...recorded.widget, value: widget.value }) !== canonical(widget)
    )
      throw new ServiceError("INVALID_REQUEST", "Expected a named parameter from a completed pinned Python run");
    const bytes = Buffer.from(insertParameter(p.bytes(version.digest), position, widget, randomUUID()));
    const data = notebookVersionSchema.parse({
      notebookId: randomUUID(),
      name: name + ".ipynb",
      snapshotName: name,
      parameterOrigin: { position, widget, runId, profileDigest: run.profileDigest },
      revision: 1,
      previous: null,
      digest: digest(bytes),
      size: bytes.length,
      cells: inspectNotebook(bytes).cells.length,
    });
    p.put(bytes);
    return { ...data, eventId: p.commit({ type: "NotebookSaved", requestId, data }).eventId };
  }
  const report = JSON.parse(p.bytes(run.reportDigest).toString("utf8"));
  const rows = notebookRows.parse(report.rows);
  const original = p.bytes(version.digest);
  const { cells } = inspectNotebook(original);
  const document = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(original));
  for (const c of document.cells)
    if (c.cell_type === "code") {
      c.outputs = [];
      c.execution_count = null;
      delete c.metadata.execution;
      delete c.metadata.trusted;
    }
  delete document.metadata.widgets;
  for (const [i, row] of rows.entries()) {
    const index = run.positions[i],
      cell = cells[index];
    if (
      cell?.kind !== "code" ||
      report.trace?.[i]?.executionId !== runId + "/" + i ||
      report.trace[i].revision !== digest(cell.source)
    )
      throw new ServiceError("INVALID_REQUEST", "Unexpected execution trace");
    const c = document.cells[index];
    c.execution_count = i + 1;
    c.outputs = row.outputs.map(o => (o.output_type === "execute_result" ? { ...o, execution_count: i + 1 } : o));
  }
  document.metadata.adept_run = { versionId, runId, engine: run.engine ?? "python", reportDigest: run.reportDigest };
  const bytes = Buffer.from(JSON.stringify(document));
  if (bytes.length > notebookLimit) throw new ServiceError("INVALID_REQUEST", "Notebook with outputs exceeds 16 MiB");
  const data = notebookVersionSchema.parse({
    notebookId: randomUUID(),
    capturedRunId: runId,
    ...(name ? { snapshotName: name } : {}),
    name: name
      ? name + ".ipynb"
      : version.name.replace(/\.ipynb$/i, "").slice(0, 210) + "-" + runId.slice(0, 8) + ".ipynb",
    revision: 1,
    previous: null,
    digest: digest(bytes),
    size: bytes.length,
    cells: cells.length,
  });
  p.put(bytes);
  return { ...data, eventId: p.commit({ type: "NotebookSaved", requestId, data }).eventId };
}
export function notebookRun(p: Project, versionId: string, runId: string) {
  const run = notebookRuns(p, versionId).find(r => r.runId === runId);
  if (!run) throw new ServiceError("INVALID_REQUEST", "Notebook execution is unavailable");
  const job = runs.get(p);
  if (job?.runId === runId && job.progress) run.progress = job.progress;
  if (run.reportDigest) {
    if (p.objectByteLength(run.reportDigest) > 8388608) throw Error("Notebook report too large");
    const report = JSON.parse(p.bytes(run.reportDigest).toString("utf8"));
    if (run.engine !== "lean4" && Array.isArray(report.rows)) {
      run.controls = [];
      for (const [i, row] of report.rows.entries()) {
        if (!Array.isArray(row?.controls) || run.positions[i] === undefined) continue;
        for (const w of row.controls) {
          const parsed = widgetControl.safeParse(w);
          if (parsed.success && run.controls.length < 64)
            run.controls.push({ position: run.positions[i], widget: parsed.data });
        }
      }
    }
    if (run.live && Array.isArray(report.staleInputs))
      run.staleInputs = report.staleInputs.filter(Number.isSafeInteger).slice(0, 1024);
    if (report.snapshotCheck) run.snapshotCheck = snapshotCheck.parse(report.snapshotCheck);
    if (report.snapshotDifferences) run.snapshotDifferences = snapshotDifferences.parse(report.snapshotDifferences);
    if (typeof report.text === "string") run.output = report.text.slice(0, 65536);
  }
  return run;
}
export async function waitForBatch(p: Project, runId: string) {
  const active = runs.get(p);
  if (active?.runId === runId) await active.finished;
}
export function cancelKernel(p: Project, runId: string) {
  const job = runs.get(p);
  if (!job || job.runId !== runId) {
    const memory = memories.get(p);
    if (job || memory?.session.lastRun !== runId) return false;
    memory.controller.abort();
    return true;
  }
  job.controller.abort();
  return true;
}
export async function stopKernel(p: Project, deadline: number) {
  const job = runs.get(p);
  const memory = memories.get(p);
  memory?.controller.abort();
  if (!job && !memory) return;
  job?.controller.abort();
  await Promise.race([
    Promise.all([job?.finished, memory?.finished]),
    new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - performance.now())).unref()),
  ]);
  if (job) job.detached = true;
}
function pythonPin(profile: ReturnType<typeof kernelProfile>) {
  return digest(canonical([profile.python, profile.executableDigest, profile.environmentDigest, profile.lockDigest]));
}
function requireProfile(batch: NotebookBatch, pin: string) {
  if (batch.profileDigest && batch.profileDigest !== pin)
    throw new ServiceError("CONFIG_CONFLICT", "Kernel profile changed");
}
export async function environments(hostDir: string): Promise<NotebookEnvironment[]> {
  const tools = path.join(hostDir, "toolchains");
  const profiles = await Promise.all(
    (["python", "lean4"] as const).map(async (engine): Promise<NotebookEnvironment> => {
      const version = engine === "python" ? python : leanVersion;
      const info = { engine, version, packages: [] as string[] };
      const dir = engine === "python" ? kernelFolder(hostDir) : path.join(tools, "lean-" + version);
      if (!fs.existsSync(dir)) return { ...info, state: "missing" };
      try {
        if (engine === "lean4") {
          const executableDigest = (await fs.promises.readFile(path.join(dir, "lean.sha256"), "utf8")).trim();
          if (
            (await fileDigest(path.join(dir, "bin", process.platform === "win32" ? "lean.exe" : "lean"))) !==
            executableDigest
          )
            throw Error();
          return {
            ...info,
            state: "installed",
            executableDigest,
            profileDigest: digest(canonical([version, executableDigest])),
            mathlibCached: await isMathlibCached(hostDir),
          };
        }
        const profile = kernelProfile(hostDir);
        if ((await fileDigest(profile.exe)) !== profile.executableDigest || lockFileDigest() !== profile.lockDigest)
          throw Error();
        info.packages = (await fs.promises.readdir(profile.dependencies))
          .filter(name => /^[a-z0-9_.+-]+\.dist-info$/i.test(name))
          .map(name => name.slice(0, -10))
          .sort();
        return {
          ...info,
          state: "installed",
          executableDigest: profile.executableDigest,
          profileDigest: pythonPin(profile),
        };
      } catch {
        return { ...info, state: "invalid" };
      }
    }),
  );
  profiles.push(await nativeEnvironment(hostDir, "r"), await nativeEnvironment(hostDir, "julia"));
  return profiles;
}
// A descriptive, exact comparison. A match alone grants no scientific approval.
export function compareCapture(
  p: Project,
  sourceRun: string,
  cells: ReturnType<typeof inspectNotebook>["cells"],
  batch: NotebookBatch,
  result: {
    rows: { status: string; outputs: unknown[]; controls?: unknown[] }[];
    executableDigest: string;
    environmentDigest?: string;
    adapterDigest?: string;
  },
): Pick<NotebookRun, "snapshotDifferences"> & { snapshotCheck: NonNullable<NotebookRun["snapshotCheck"]> } {
  const source = p.events.find(e => e.eventId === sourceRun && e.type === "NotebookBatchStarted");
  if (!source) return { snapshotCheck: "incomplete" };
  const original = notebookRuns(p, String(source.data.versionId)).find(r => r.runId === sourceRun);
  const positions = cells.filter(c => c.kind === "code").map(c => c.index);
  if (
    !original?.reportDigest ||
    original.outcome !== "completed" ||
    canonical(positions) !== canonical(batch.positions) ||
    canonical(original.positions) !== canonical(positions) ||
    result.rows.length !== positions.length ||
    result.rows.some(r => r.status !== "ok")
  )
    return { snapshotCheck: "incomplete" };
  if (p.objectByteLength(original.reportDigest) > 8388608) throw Error("Notebook report too large");
  const report = JSON.parse(p.bytes(original.reportDigest).toString("utf8"));
  if (
    (original.engine ?? "python") !== (batch.engine ?? "python") ||
    report.executableDigest !== result.executableDigest ||
    report.environmentDigest !== result.environmentDigest ||
    report.adapterDigest !== result.adapterDigest
  )
    return { snapshotCheck: "differentEnvironment" };
  const rows = notebookRows.parse(report.rows);
  if (
    rows.length !== positions.length ||
    positions.some(
      (index, i) =>
        report.trace?.[i]?.revision !== digest(cells[index].source) ||
        report.trace[i].executionId !== sourceRun + "/" + i ||
        rows[i].status !== "ok",
    )
  )
    return { snapshotCheck: "incomplete" };
  const differences: NonNullable<NotebookRun["snapshotDifferences"]> = [];
  for (const [i, row] of rows.entries()) {
    for (const field of ["outputs", "controls"] as const) {
      const before = canonical(row[field] ?? []);
      const after = canonical(result.rows[i][field] ?? []);
      if (before !== after)
        differences.push({ position: positions[i], field, before: digest(before), after: digest(after) });
    }
  }
  return { snapshotCheck: differences.length ? "changedOutputs" : "sameOutputs", snapshotDifferences: differences };
}
export function startBatch(p: Project, hostDir: string, requestId: string, input: NotebookBatch) {
  p.assertHealthy();
  const batch = batchSchema.parse(input);
  const prior = p.events.find(e => e.requestId === requestId);
  if (prior) {
    if (prior.type !== "NotebookBatchStarted" || canonical(prior.data) !== canonical(batch))
      throw new ServiceError("REQUEST_ID_REUSED", "Different notebook request");
    return notebookRun(p, batch.versionId, prior.eventId);
  }
  if (runs.has(p)) throw new ServiceError("CONFIG_CONFLICT", "A notebook run is active");
  const version = history(p).find(v => v.eventId === batch.versionId);
  if (!version || p.objectByteLength(version.digest) !== version.size)
    throw new ServiceError("CONFIG_CONFLICT", "Unknown notebook revision");
  if (
    version.parameterOrigin &&
    ((batch.engine ?? "python") !== "python" || batch.profileDigest !== version.parameterOrigin.profileDigest)
  )
    throw new ServiceError("CONFIG_CONFLICT", "Parameter snapshot requires the original Python profile");
  const previous = memories.get(p);
  if (batch.live && (!batch.engine || batch.engine === "lean4" || batch.positions.length !== 1 || !batch.profileDigest))
    throw new ServiceError("INVALID_REQUEST", "Live execution requires one cell and a pinned Jupyter kernel");
  if (
    previous
      ? !batch.live ||
        previous.controller.signal.aborted ||
        previous.session.notebookId !== version.notebookId ||
        previous.session.engine !== batch.engine ||
        previous.session.profileDigest !== batch.profileDigest ||
        batch.live.after !== previous.session.lastRun
      : batch.live?.after
  )
    throw new ServiceError("CONFIG_CONFLICT", "Kernel session changed or must be stopped");
  const channel = previous?.channel ?? (batch.live ? new LiveKernel() : undefined);
  const { cells } = inspectNotebook(p.bytes(version.digest));
  const sources = batch.positions.map(i => {
    if (cells[i]?.kind !== "code") throw new ServiceError("INVALID_REQUEST", "Expected a code cell");
    return cells[i].source;
  });
  const parameter = batch.live?.control;
  if (parameter) {
    const after = batch.live?.after;
    if (!after || batch.engine !== "python") throw new ServiceError("INVALID_REQUEST", "Expected live Python widget");
    const last = notebookRun(p, batch.versionId, after);
    if (
      last.outcome !== "completed" ||
      !last.controls?.some(
        ({ position, widget }) =>
          position === batch.positions[0] && canonical({ ...widget, value: parameter.value }) === canonical(parameter),
      )
    )
      throw new ServiceError("INVALID_REQUEST", "Unknown widget for this kernel");
    sources[0] = parameterSource(parameter);
  }
  const progress = (value: NotebookRun["progress"]) => {
    job.progress = value;
  };
  let execute: (
    signal: AbortSignal,
  ) => ReturnType<typeof runPythonCells> | ReturnType<typeof runLeanCells> | ReturnType<typeof runNativeCells>;
  if (batch.mathlib && batch.engine !== "lean4") {
    throw new ServiceError("INVALID_REQUEST", "Mathlib is only supported for Lean 4 notebook runs");
  }
  if (batch.engine === "lean4") {
    const version = leanVersion,
      prefix = path.join(hostDir, "toolchains", "lean-" + version);
    if (Buffer.byteLength(sources.join("\n")) > 1024 * 1024)
      throw new ServiceError("INVALID_REQUEST", "Lean input exceeds 1 MiB");
    let executableSha256;
    try {
      executableSha256 = fs.readFileSync(path.join(prefix, "lean.sha256"), "utf8").trim();
    } catch {
      throw new ServiceError("INVALID_REQUEST", "Lean 4.37.1 unavailable");
    }
    requireProfile(batch, digest(canonical([version, executableSha256])));
    const runtime = { prefix, version, executableSha256 };
    const useMathlib = batch.mathlib === true;
    execute = async signal => {
      if (useMathlib && !(await isMathlibCached(hostDir))) {
        throw new ServiceError("INVALID_REQUEST", "Cache Mathlib sources first");
      }
      return await runLeanCells(runtime, hostDir, sources, signal, useMathlib);
    };
  } else if (batch.engine === "r" || batch.engine === "julia") {
    const engine = batch.engine;
    if (!batch.profileDigest) throw new ServiceError("CONFIG_CONFLICT", "Pinned native kernel required");
    const pinnedDigest = batch.profileDigest;
    execute = async signal => {
      const { profile, source, profileDigest, program } = await nativeProfileByDigest(hostDir, engine, pinnedDigest);
      requireProfile(batch, profileDigest);
      return runNativeCells(
        hostDir,
        engine,
        source,
        profile,
        program,
        sources,
        signal,
        false,
        channel,
        undefined,
        progress,
      );
    };
  } else
    try {
      const runtime = kernelProfile(hostDir);
      requireProfile(batch, pythonPin(runtime));
      execute = signal => runPythonCells(hostDir, runtime, sources, signal, channel, progress);
    } catch (e) {
      if (e instanceof ServiceError) throw e;
      throw new ServiceError("INVALID_REQUEST", "Missing or invalid ipykernel environment");
    }
  const runId = p.commit({ type: "NotebookBatchStarted", requestId, data: batch }).eventId;
  const job: Active = {
    runId,
    controller: previous?.controller ?? new AbortController(),
    finished: Promise.resolve(),
    detached: false,
  };
  runs.set(p, job);
  job.finished = (async () => {
    let fault: NotebookRun["fault"];
    let outcome: NotebookRun["outcome"] = "failed";
    let reportDigest: string | undefined;
    try {
      const memory: Memory | undefined = channel
        ? (previous ?? {
            channel,
            controller: job.controller,
            finished: Promise.resolve(),
            revisions: new Map(),
            session: {
              kernelInstanceId: runId,
              lastRun: runId,
              engine: batch.engine!,
              profileDigest: batch.profileDigest!,
              notebookId: version.notebookId,
            },
          })
        : undefined;
      if (memory) {
        memory.session.lastRun = runId;
        memories.set(p, memory);
        if (!previous)
          memory.finished = execute(job.controller.signal)
            .then(
              () => memory.channel.close(new KernelFault("kernelExit", "Kernel exited")),
              err => memory.channel.close(err),
            )
            .finally(() => {
              if (memories.get(p) === memory) memories.delete(p);
            });
      }
      const currentPos = batch.positions[0];
      const currentCell = cells[currentPos];
      const currentKey = currentCell?.id ?? "pos:" + currentPos;
      const staleInputs = memory
        ? [
            ...new Set(
              [...memory.revisions.entries()].flatMap(([key, r]) => {
                if (key === currentKey) return [];
                const idx = r.id ? cells.findIndex(c => c.id === r.id) : r.position;
                const cell = idx >= 0 ? cells[idx] : undefined;
                if (!cell || cell.kind !== "code" || digest(cell.source) !== r.revision) {
                  return [idx >= 0 ? idx : r.position];
                }
                return [];
              }),
            ),
          ]
        : [];
      const result = memory
        ? { rows: notebookRows.parse([await memory.channel.request(sources[0], job.controller.signal)]), staleInputs }
        : await execute(job.controller.signal);
      if (!parameter && memory && result.rows.every(r => r.status === "ok"))
        memory.revisions.set(currentKey, {
          position: currentPos,
          id: currentCell.id,
          revision: digest(sources[0]),
        });
      if (job.detached) return;
      job.controller.signal.throwIfAborted();
      const text = result.rows
        .map(
          (r, i) =>
            "[" +
            (batch.positions[i] + 1) +
            "] " +
            r.status +
            "\n" +
            r.outputs
              .map(o => {
                if (o.output_type === "stream") return o.text;
                if (o.output_type === "error") return o.ename + ": " + o.evalue;
                const plain = o.data["text/plain"];
                return typeof plain === "string" ? plain : "[MIME]";
              })
              .join("\n"),
        )
        .join("\n");
      const trace = result.rows.map((r, i) => ({
        executionId: runId + "/" + i,
        epoch: runId,
        kernelInstanceId: memory?.session.kernelInstanceId ?? runId,
        cell: parameter
          ? "widget/" + parameter.variable
          : (cells[batch.positions[i]].id ?? batch.versionId + "/" + batch.positions[i]),
        revision: digest(sources[i]),
        dependencyKind: "conservative",
        predecessors: i ? [runId + "/" + (i - 1)] : batch.live?.after ? [batch.live.after + "/0"] : [],
        message: r.message,
      }));
      const comparison =
        version.capturedRunId && "environmentDigest" in result
          ? compareCapture(p, version.capturedRunId, cells, batch, result)
          : {};
      reportDigest = p.json({ ...result, ...comparison, trace, text: text.slice(0, 65536) });
      outcome = result.rows.every(r => r.status === "ok") ? "completed" : "failed";
    } catch (e) {
      if (job.detached) return;
      if (job.controller.signal.aborted) outcome = "cancelled";
      else {
        if (channel) job.controller.abort();
        fault =
          e instanceof KernelFault
            ? e.code
            : e instanceof LiveKernelLimitError
              ? "kernelLimit"
              : e instanceof DOMException && e.name === "TimeoutError"
                ? "kernelTimeout"
                : e instanceof ServiceError && e.failure.code === "SANDBOX_DENIED"
                  ? "kernelSandbox"
                  : e instanceof ServiceError && e.failure.code === "CONFIG_CONFLICT"
                    ? "kernelProfile"
                    : "kernelFailure";
        if (fault === "kernelExit" || fault === "kernelTimeout" || fault === "kernelLimit") outcome = "interrupted";
      }
    }
    if (!job.detached)
      p.commit({
        type: "NotebookBatchEnded",
        requestId: "notebook-finish/" + runId,
        data: { runId, outcome, ...(fault ? { fault } : {}), ...(reportDigest ? { reportDigest } : {}) },
      });
  })()
    .catch(() => {
      console.error("Could not persist notebook execution receipt");
    })
    .finally(() => runs.delete(p));
  return notebookRun(p, batch.versionId, runId);
}
