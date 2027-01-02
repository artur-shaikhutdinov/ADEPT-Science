// The open and the remembered projects, the inbox over all of them, and a project's summary, journal and copies:
// `host.projects.*`, `host.inbox.*`, `project.*`, `journal.*`. The host keeps what they work on: it opens and closes the
// projects and sends the inbox to its subscribers. Not here: `project.demo` (samples.ts), `project.evidence` (graph.ts)
// and `project.rerunVerify` (science.ts).
import { environmentManager } from "../environment-manager.ts";
import { proposeNotebook } from "../notebook-result.ts";
import {
  kernelSession,
  environments,
  notebookRun,
  notebookRuns,
  cancelKernel,
  startBatch,
  captureRun,
} from "../kernel.ts";
import * as books from "../notebooks.ts";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  ServiceError,
  failureOf,
  provenance,
  type CellExecution,
  type EventRecord,
  type HostRecentProject,
  type HostRestoreReport,
  type InboxState,
  type RpcResultOf,
} from "../../../../packages/contracts/src/index.ts";
import { assertFullPath } from "../../../../packages/execution/src/index.ts";
import { moveSnapshot } from "../data.ts";
import { getProjectReadOnlyState, refreshProjectReadOnlyState } from "../dataLinks.ts";
import type { TransferCoordinator } from "../project-transfer.ts";
import {
  subscribeAfterAnswer,
  unsubscribe,
  type ProjectHost,
  type ProjectRuntime,
  type RpcHandlers,
} from "./shared.ts";

type OpenedProject = Pick<ProjectRuntime, "projectId" | "root" | "project" | "trusted">;

export type ProjectsHost = ProjectHost<"projectId" | "project" | "journalSubs" | "trusted"> & {
  getHostDir: () => string;
  openProject: (root: string, options: { mustExist: boolean; expectedProjectId?: string }) => OpenedProject;
  /** Refuses while the project has active work. */
  closeProject: (projectIdOrRoot: string) => Promise<{ closed: string }>;
  /** Marks an open project as trusted or untrusted in `<hostDir>/trust.json` (#53). */
  setProjectTrust: (projectIdOrRoot: string, trusted: boolean) => { projectId: string; root: string; trusted: boolean };
  listProjectsSummary: () => RpcResultOf<"host.projects.list">["projects"];
  listRecentProjects: () => HostRecentProject[];
  setRecentAvailability: (root: string, projectId: string, available: boolean) => void;
  /** What happened to the projects that the last host had open. */
  restoreReport: () => HostRestoreReport;
  /** Why the list of remembered projects could not be read or written. */
  registryError: () => string | null;
  /** The inbox items of all open projects, with their revision. */
  readInbox: () => InboxState;
  inboxSubs: Pick<Map<string, (inbox: InboxState) => void>, "set" | "has" | "delete">;
  /** Finds a file that ships with the app. Only `host.ts` can: it looks from its own place in the source or the bundle. */
  resolveAppAsset: (relPath: string) => string;
  manageEnvironment?: ReturnType<typeof environmentManager>;
  transfers: Pick<TransferCoordinator, "plan" | "start" | "status" | "cancel" | "report">;
};

export function projectsHandlers(host: ProjectsHost) {
  const manage = host.manageEnvironment ?? environmentManager();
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
        const ro = getProjectReadOnlyState(rt.project);
        return {
          projectId: rt.projectId,
          root: rt.root,
          sequence: rt.project.events.length,
          summary: rt.project.summary(),
          trusted: rt.trusted,
          ...(ro.readOnly ? { readOnly: true, readOnlyReason: ro.readOnlyReason } : {}),
        };
      },
      "host.projects.close": ({ projectId }) => host.closeProject(projectId),
      "host.projects.trust.set": ({ projectId, trusted }) => host.setProjectTrust(projectId, trusted),
      "host.inbox.list": () => host.readInbox(),
      "host.inbox.subscribe": (_params, { conn }) => {
        const inbox = host.readInbox();
        const streamId = subscribeAfterAnswer(conn, host.inboxSubs, (payload: InboxState) => ({
          topic: "host.inbox",
          payload,
        }));
        return { streamId, ...inbox };
      },
      "project.inspect": ({ projectId }) => {
        const rt = host.requireProject(projectId);
        rt.project.assertHealthy();
        return rt.project.summary();
      },
      "project.export": ({ projectId, dest }) => {
        const rt = host.requireProject(projectId);
        assertFullPath("dest path", dest);
        rt.project.assertHealthy();
        rt.project.archive(dest);
        return { exported: dest };
      },
      "project.exportDirectory": ({ projectId, dest }) => {
        const project = host.requireProject(projectId).project;
        assertFullPath("dest path", dest);
        project.assertHealthy();
        return moveSnapshot(project.dir, dest, project);
      },
      "project.importDirectory": ({ src, dest }) => {
        assertFullPath("src path", src);
        assertFullPath("dest path", dest);
        return moveSnapshot(src, dest);
      },
      "project.transfer.plan": (params, call) => host.transfers.plan(params, call),
      "project.transfer.start": (params, call) => host.transfers.start(params, call),
      "project.transfer.status": (params, call) => host.transfers.status(params, call),
      "project.transfer.cancel": (params, call) => host.transfers.cancel(params, call),
      "project.transfer.report": (params, call) => host.transfers.report(params, call),
      "environment.manage": ({ projectId, command }) =>
        manage(host.getHostDir(), projectId, command, () => {
          if (!host.requireProject(projectId).trusted)
            throw new ServiceError("UNAUTHORIZED", "Trusted project required");
        }),
      "notebook.session": ({ projectId }) => kernelSession(host.requireProject(projectId).project),
      "environment.list": async ({ projectId }) => {
        const rt = host.requireProject(projectId);
        return { trusted: rt.trusted, profiles: await environments(host.getHostDir()) };
      },
      "notebook.run": ({ projectId, requestId, ...batch }) => {
        const rt = host.requireProject(projectId);
        if (!rt.trusted) throw new ServiceError("UNAUTHORIZED", "Notebook execution requires a trusted project");
        return startBatch(rt.project, host.getHostDir(), requestId, batch);
      },
      "notebook.runs": ({ projectId, versionId }) => notebookRuns(host.requireProject(projectId).project, versionId),
      "notebook.result": ({ projectId, versionId, runId }) =>
        notebookRun(host.requireProject(projectId).project, versionId, runId),
      "notebook.propose": ({ projectId, versionId, runId, requestId, replaces }) => {
        const rt = host.requireProject(projectId);
        if (!rt.trusted) throw new ServiceError("UNAUTHORIZED", "Trusted project required");
        return proposeNotebook(rt.project, versionId, runId, requestId, replaces);
      },
      "notebook.capture": ({ projectId, versionId, runId, requestId, name, parameter }) =>
        captureRun(host.requireProject(projectId).project, versionId, runId, requestId, name, parameter),
      "notebook.cancel": ({ projectId, runId }) => cancelKernel(host.requireProject(projectId).project, runId),
      "notebook.history": ({ projectId }) => books.history(host.requireProject(projectId).project),
      "notebook.upload": ({ projectId, uploadId, offset, base64 }) =>
        books.upload(host.requireProject(projectId).project, uploadId, offset, base64),
      "notebook.discard": ({ projectId, uploadId }) => books.discard(host.requireProject(projectId).project, uploadId),
      "notebook.save": ({ projectId, uploadId, requestId, ...save }) =>
        books.save(host.requireProject(projectId).project, uploadId, requestId, save),
      "notebook.read": ({ projectId, eventId, offset }) =>
        books.read(host.requireProject(projectId).project, eventId, offset),
      "project.notebook": () => {
        const assetPath = host.resolveAppAsset("fixtures/notebook.json");
        const raw = fs.readFileSync(assetPath, "utf8");
        // The notebook trace that ships with the app.
        const trace: CellExecution[] = JSON.parse(raw);
        return trace.map(e => ({ id: e.executionId, ...provenance(trace, e.executionId) }));
      },
      "journal.subscribe": ({ projectId, afterSequence, includeSnapshot }, { conn }) => {
        const rt = host.requireProject(projectId);
        const after = afterSequence ?? 0;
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
          ...(includeSnapshot ? { snapshot: rt.project.summary() } : {}),
        };
      },
      "journal.receipt": ({ projectId, requestId }) => {
        const rt = host.requireProject(projectId);
        return rt.project.receipt(rt.projectId, requestId);
      },
      "journal.verify": ({ projectId }) => {
        const rt = host.requireProject(projectId);
        const verified = rt.project.verify();
        // Verify embedded external CAS integrity (CORRUPT_STORE priority over EXTERNAL_DATA_MISSING)
        // and refresh read-only lock state if external files changed or disappeared on disk.
        refreshProjectReadOnlyState(rt.project);
        return verified;
      },
      "journal.unsubscribe": unsubscribe,

      // Each `*.unsubscribe` ends any subscription. These two are for the subscriptions of the methods in harness.ts.
      "harness.events.unsubscribe": unsubscribe,
      "harness.wire.unsubscribe": unsubscribe,
    } satisfies Partial<RpcHandlers>,
  };
}
