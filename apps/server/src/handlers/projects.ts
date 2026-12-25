// The open and the remembered projects, the inbox over all of them, and a project's summary, journal and copies:
// `host.projects.*`, `host.inbox.*`, `project.*`, `journal.*`. The host keeps what they work on: it opens and closes the
// projects and sends the inbox to its subscribers. Not here: `project.demo` (samples.ts), `project.evidence` (graph.ts)
// and `project.rerunVerify` (science.ts).
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  failureOf,
  provenance,
  ServiceError,
  type CellExecution,
  type EventRecord,
  type HostRecentProject,
  type HostRestoreReport,
  type InboxItem,
  type RpcEvtFrame,
  type RpcResultOf,
} from "../../../../packages/contracts/src/index.ts";
import { assertFullPath } from "../../../../packages/execution/src/index.ts";
import { moveSnapshot } from "../data.ts";
import {
  unsubscribe,
  type ProjectHost,
  type ProjectRuntime,
  type RpcHandlers,
  type UnmappedHandlers,
} from "./shared.ts";

type OpenedProject = Pick<ProjectRuntime, "projectId" | "root" | "project">;

export type ProjectsHost = ProjectHost<"projectId" | "project" | "journalSubs"> & {
  openProject: (root: string, options: { mustExist: boolean; expectedProjectId?: string }) => OpenedProject;
  /** Refuses while the project has active work. */
  closeProject: (projectIdOrRoot: string) => Promise<{ closed: string }>;
  listProjectsSummary: () => RpcResultOf<"host.projects.list">["projects"];
  listRecentProjects: () => HostRecentProject[];
  setRecentAvailability: (root: string, projectId: string, available: boolean) => void;
  /** What happened to the projects that the last host had open. */
  restoreReport: () => HostRestoreReport;
  /** Why the list of remembered projects could not be read or written. */
  registryError: () => string | null;
  /** The inbox items of all open projects. */
  listInbox: () => InboxItem[];
  inboxSubs: Pick<Map<string, (items: InboxItem[]) => void>, "set" | "delete">;
  /** Finds a file that ships with the app. Only `host.ts` can: it looks from its own place in the source or the bundle. */
  resolveAppAsset: (relPath: string) => string;
};

export function projectsHandlers(host: ProjectsHost) {
  return {
    mapped: {
      "host.projects.list": () => {
        const registryError = host.registryError();
        return {
          projects: host.listProjectsSummary(),
          recent: host.listRecentProjects(),
          restore: host.restoreReport(),
          ...(registryError ? { registryError } : {}),
        };
      },
      "host.projects.open": ({ root, mustExist, expectedProjectId }) => {
        assertFullPath("root path", root);
        let rt: OpenedProject;
        try {
          rt = host.openProject(root, { mustExist: mustExist === true, expectedProjectId });
        } catch (error) {
          // A recent that turned out to be gone or replaced is shown as unavailable from now on.
          const code = failureOf(error).code;
          if (expectedProjectId && (code === "PROJECT_NOT_FOUND" || code === "PROJECT_MISMATCH")) {
            host.setRecentAvailability(root, expectedProjectId, false);
          }
          throw error;
        }
        return {
          projectId: rt.projectId,
          root: rt.root,
          sequence: rt.project.events.length,
          summary: rt.project.summary(),
        };
      },
      "host.projects.close": ({ projectId }) => host.closeProject(projectId),
    } satisfies Partial<RpcHandlers>,
    unmapped: {
      "host.inbox.list": () => ({ items: host.listInbox() }),
      "host.inbox.subscribe": ({ conn }) => {
        const streamId = randomUUID();
        const push = (items: InboxItem[]) => {
          const evt: RpcEvtFrame = { kind: "evt", streamId, topic: "host.inbox", payload: { items } };
          conn.send(evt);
        };
        host.inboxSubs.set(streamId, push);
        conn.cleanups.set(streamId, () => host.inboxSubs.delete(streamId));
        return { streamId, items: host.listInbox() };
      },
      "project.inspect": ({ projectId }) => {
        const rt = host.requireProject(projectId);
        rt.project.assertHealthy();
        return rt.project.summary();
      },
      "project.export": ({ conn, p, projectId }) => {
        if (conn.transport !== "ipc") throw new ServiceError("UNAUTHORIZED", "Local only");
        const rt = host.requireProject(projectId);
        rt.project.assertHealthy();
        const dest = String(p.dest || "");
        if (!dest) throw new ServiceError("INVALID_REQUEST", "dest path is required");
        rt.project.archive(dest);
        return { exported: dest };
      },
      "project.exportDirectory": ({ conn, p, projectId }) => {
        if (conn.transport !== "ipc") throw new ServiceError("UNAUTHORIZED", "Local only");
        const project = host.requireProject(projectId).project;
        return moveSnapshot(project.dir, p.dest, project);
      },
      "project.importDirectory": ({ conn, p }) => {
        if (conn.transport !== "ipc") throw new ServiceError("UNAUTHORIZED", "Local only");
        return moveSnapshot(p.src, p.dest);
      },
      "project.notebook": () => {
        const assetPath = host.resolveAppAsset("fixtures/notebook.json");
        const raw = fs.readFileSync(assetPath, "utf8");
        // The notebook trace that ships with the app.
        const trace: CellExecution[] = JSON.parse(raw);
        return trace.map(e => ({ id: e.executionId, ...provenance(trace, e.executionId) }));
      },
      "journal.subscribe": ({ conn, p, projectId }) => {
        const rt = host.requireProject(projectId);
        const after = typeof p.afterSequence === "number" ? p.afterSequence : 0;
        const streamId = randomUUID();

        // Live-first subscription (T3 ws.ts pattern): events are queued from here until the answer and the later pages
        // have been sent, so none is lost and none overtakes them.
        let catchingUp = true;
        const catchupQueue: EventRecord[] = [];
        let lastSent = after;
        const listener = (ev: EventRecord) => {
          if (catchingUp) {
            catchupQueue.push(ev);
            return;
          }
          if (ev.seq <= lastSent) return;
          lastSent = ev.seq;
          conn.send({
            kind: "evt",
            streamId,
            topic: "journal.event",
            seq: ev.seq,
            payload: ev,
          });
        };
        rt.journalSubs.set(streamId, listener);
        conn.cleanups.set(streamId, () => rt.journalSubs.delete(streamId));

        let firstPage: ReturnType<ProjectRuntime["project"]["subscribe"]>;
        try {
          firstPage = rt.project.subscribe(rt.projectId, after, 256);
        } catch (error) {
          // The client gets no stream ID, so it could never end this subscription.
          rt.journalSubs.delete(streamId);
          conn.cleanups.delete(streamId);
          throw error;
        }
        lastSent = firstPage.events.at(-1)?.seq ?? after;
        let cursor = firstPage.nextAfter;
        const trailingPages: EventRecord[] = [];
        let pageHasMore = firstPage.hasMore;
        while (pageHasMore) {
          const next = rt.project.subscribe(rt.projectId, cursor, 256);
          for (const ev of next.events) {
            if (ev.seq > lastSent) {
              lastSent = ev.seq;
              trailingPages.push(ev);
            }
          }
          cursor = next.nextAfter;
          pageHasMore = next.hasMore;
        }

        // The host sends the answer in a microtask after this handler, so before this. Also needed without later pages:
        // an event can be committed before the answer is sent, for example by the next request of the same chunk.
        setImmediate(() => {
          if (!rt.journalSubs.has(streamId)) return;
          for (const ev of trailingPages) {
            conn.send({ kind: "evt", streamId, topic: "journal.event", seq: ev.seq, payload: ev });
          }
          // Also takes the events that are queued while it sends.
          for (const ev of catchupQueue) {
            if (ev.seq <= lastSent) continue;
            lastSent = ev.seq;
            conn.send({ kind: "evt", streamId, topic: "journal.event", seq: ev.seq, payload: ev });
          }
          catchingUp = false;
        });

        return {
          streamId,
          projectId: rt.projectId,
          events: firstPage.events,
          sequence: firstPage.sequence,
          hasMore: firstPage.hasMore,
          nextAfter: firstPage.nextAfter,
          ...(p.includeSnapshot ? { snapshot: rt.project.summary() } : {}),
        };
      },
      "journal.receipt": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.project.receipt(rt.projectId, p.requestId);
      },
      "journal.verify": ({ projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.project.verify();
      },
      "journal.unsubscribe": unsubscribe,

      // Each `*.unsubscribe` ends any subscription. These two are for the subscriptions of the harness methods, which are
      // still in `host.ts`, and move with them.
      "harness.events.unsubscribe": unsubscribe,
      "harness.wire.unsubscribe": unsubscribe,
    } satisfies UnmappedHandlers,
  };
}
