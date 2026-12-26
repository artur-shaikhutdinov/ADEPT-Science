// Script runs in the OS sandbox and the log jobs: `exec.*`, `jobs.*`.
import type { ProjectHost, RpcHandlers } from "./shared.ts";

export function execHandlers(host: ProjectHost<"supervisor" | "jobs">) {
  return {
    mapped: {
      "exec.run.start": ({ projectId, spec, workspaceRoot }) =>
        host.requireProject(projectId).supervisor.start(spec, workspaceRoot ?? undefined),
      "exec.run.status": ({ projectId, attemptId }) => host.requireProject(projectId).supervisor.status(attemptId),
      "exec.run.logs": ({ projectId, attemptId, stream, byteOffset, maxBytes }) =>
        host
          .requireProject(projectId)
          .supervisor.logs(attemptId, stream ?? undefined, byteOffset ?? undefined, maxBytes ?? undefined),
      "exec.run.cancel": ({ projectId, attemptId }) => host.requireProject(projectId).supervisor.cancel(attemptId),
      "exec.sandbox.probe": ({ projectId }) => host.requireProject(projectId).supervisor.probe(),

      // --- Log Jobs (P0/V-07 Benchmark Compatibility) ---
      "jobs.load": ({ projectId, count, delay }) =>
        host.requireProject(projectId).jobs.start(count ?? 100000, delay ?? 5),
      "jobs.status": ({ projectId }) => host.requireProject(projectId).jobs.status(),
      "jobs.lines": ({ projectId, jobId, from, limit }) =>
        host.requireProject(projectId).jobs.lines(jobId, from ?? 0, limit ?? 2000),
      "jobs.cancel": ({ projectId, jobId }) => host.requireProject(projectId).jobs.cancel(jobId),
    } satisfies Partial<RpcHandlers>,
  };
}
