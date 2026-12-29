import { kernelProfile } from "../../../packages/execution/src/kernel-install.ts";

import { runPythonCells } from "../../../packages/execution/src/python-cells.ts";
import {
  canonical,
  digest,
  inspectNotebook,
  ServiceError,
  type NotebookBatch,
  type NotebookRun,
  batchSchema,
  kernelExitSchema,
} from "../../../packages/contracts/src/index.ts";
import type { Project } from "../../../packages/storage/src/index.ts";
import { history } from "./notebooks.ts";

type Active = { controller: AbortController; runId: string; finished: Promise<void>; detached: boolean };
const runs = new WeakMap<Project, Active>();
export const kernelBusy = (p: Project) => runs.has(p);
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
export function notebookRun(p: Project, versionId: string, runId: string) {
  const run = notebookRuns(p, versionId).find(r => r.runId === runId);
  if (!run) throw new ServiceError("INVALID_REQUEST", "Notebook execution is unavailable");
  if (run.reportDigest) {
    if (p.objectByteLength(run.reportDigest) > 8388608) throw Error("Notebook report too large");
    const report = JSON.parse(p.bytes(run.reportDigest).toString("utf8"));
    if (typeof report.text === "string") run.output = report.text.slice(0, 65536);
  }
  return run;
}
export function cancelKernel(p: Project, runId: string) {
  const job = runs.get(p);
  if (!job || job.runId !== runId) return false;
  job.controller.abort();
  return true;
}
export async function stopKernel(p: Project, deadline: number) {
  const job = runs.get(p);
  if (!job) return;
  job.controller.abort();
  await Promise.race([
    job.finished,
    new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - performance.now())).unref()),
  ]);
  job.detached = true;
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
  const { cells } = inspectNotebook(p.bytes(version.digest));
  const sources = batch.positions.map(i => {
    if (cells[i]?.kind !== "code") throw new ServiceError("INVALID_REQUEST", "Expected a code cell");
    return cells[i].source;
  });
  let runtime: ReturnType<typeof kernelProfile>;
  try {
    runtime = kernelProfile(hostDir);
  } catch {
    throw new ServiceError("INVALID_REQUEST", "Missing or invalid ipykernel environment");
  }
  const runId = p.commit({ type: "NotebookBatchStarted", requestId, data: batch }).eventId;
  const job: Active = { runId, controller: new AbortController(), finished: Promise.resolve(), detached: false };
  runs.set(p, job);
  job.finished = (async () => {
    let outcome: "failed" | "completed" | "cancelled" = "failed";
    let reportDigest: string | undefined;
    try {
      const result = await runPythonCells(hostDir, runtime, sources, job.controller.signal);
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
        kernelInstanceId: runId,
        cell: cells[batch.positions[i]].id ?? batch.versionId + "/" + batch.positions[i],
        revision: digest(sources[i]),
        dependencyKind: "conservative",
        predecessors: i ? [runId + "/" + (i - 1)] : [],
        message: r.message,
      }));
      reportDigest = p.json({ ...result, trace, text: text.slice(0, 65536) });
      outcome = result.rows.every(r => r.status === "ok") ? "completed" : "failed";
    } catch {
      if (job.detached) return;
      if (job.controller.signal.aborted) outcome = "cancelled";
    }
    if (!job.detached)
      p.commit({
        type: "NotebookBatchEnded",
        requestId: "notebook-finish/" + runId,
        data: { runId, outcome, ...(reportDigest ? { reportDigest } : {}) },
      });
  })()
    .catch(() => {
      console.error("Could not persist notebook execution receipt");
    })
    .finally(() => runs.delete(p));
  return notebookRun(p, batch.versionId, runId);
}
