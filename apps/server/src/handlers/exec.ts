// Script runs in the OS sandbox and the log jobs: `exec.*`, `jobs.*`.
import type { ProjectHost, RpcHandlers, UnmappedHandlers } from "./shared.ts";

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
    } satisfies Partial<RpcHandlers>,
    unmapped: {
      "exec.sandbox.probe": ({ projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.supervisor.probe();
      },

      // --- Log Jobs (P0/V-07 Benchmark Compatibility) ---
      "jobs.load": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.jobs.start(Number(p.count ?? 100000), Number(p.delay ?? 5));
      },
      "jobs.status": ({ projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.jobs.status();
      },
      "jobs.lines": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.jobs.lines(String(p.jobId || ""), Number(p.from ?? 0), Number(p.limit ?? 2000));
      },
      "jobs.cancel": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.jobs.cancel(String(p.jobId || ""));
      },
    } satisfies UnmappedHandlers,
  };
}
