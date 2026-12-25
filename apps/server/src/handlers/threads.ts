// The chat threads of a project, which are kept outside the journal: `thread.*`.
import type { ProjectHost, UnmappedHandlers } from "./shared.ts";

export type ThreadsHost = ProjectHost<"threads">;

export function threadsHandlers(host: ThreadsHost) {
  return {
    unmapped: {
      "thread.list": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return { threads: rt.threads.list(Boolean(p.includeArchived)) };
      },
      "thread.history": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.threads.history(String(p.threadId || ""));
      },
      "thread.create": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.threads.create({
          ...(typeof p.title === "string" ? { title: p.title } : {}),
          ...(p.triage ? { triage: p.triage } : {}),
        });
      },
      "thread.update": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.threads.update(String(p.threadId || ""), {
          ...(typeof p.title === "string" ? { title: p.title } : {}),
          ...(p.triage ? { triage: p.triage } : {}),
          ...(Array.isArray(p.items) ? { items: p.items } : {}),
        });
      },
      "thread.archive": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.threads.archive(String(p.threadId || ""));
      },
      "thread.restore": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.threads.restore(String(p.threadId || ""), p.triage);
      },
    } satisfies UnmappedHandlers,
  };
}
