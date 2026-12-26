// The chat threads of a project, which are kept outside the journal: `thread.*`.
import type { ProjectHost, RpcHandlers } from "./shared.ts";

export type ThreadsHost = ProjectHost<"threads">;

export function threadsHandlers(host: ThreadsHost) {
  return {
    mapped: {
      "thread.list": ({ projectId, includeArchived }) => ({
        threads: host.requireProject(projectId).threads.list(includeArchived ?? false),
      }),
      "thread.history": ({ projectId, threadId }) => host.requireProject(projectId).threads.history(threadId),
      "thread.create": ({ projectId, title, triage }) =>
        host.requireProject(projectId).threads.create({
          ...(typeof title === "string" ? { title } : {}),
          ...(triage ? { triage } : {}),
        }),
      "thread.update": ({ projectId, threadId, title, triage, items, changed }) =>
        host.requireProject(projectId).threads.update(threadId, {
          ...(typeof title === "string" ? { title } : {}),
          ...(triage ? { triage } : {}),
          ...(items ? { items } : {}),
          ...(changed ? { changed } : {}),
        }),
      "thread.archive": ({ projectId, threadId }) => host.requireProject(projectId).threads.archive(threadId),
      "thread.restore": ({ projectId, threadId, triage }) =>
        host.requireProject(projectId).threads.restore(threadId, triage ?? undefined),
    } satisfies Partial<RpcHandlers>,
  };
}
