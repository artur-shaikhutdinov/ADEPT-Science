// The sample projects that the host keeps in `<hostDir>/samples`, and the oscillator runs of `project.demo`:
// `host.sample.open`, `project.demo`.
import fs from "node:fs";
import path from "node:path";
import { bindingId as defaultBindingId, ServiceError } from "../../../../packages/contracts/src/index.ts";
import {
  SAMPLE_PROGRESS_TOPIC,
  sampleProgressIdSchema,
  type SampleKind,
  type SampleProgress,
} from "../../../../packages/contracts/src/browser.ts";
import { runOscillatorWorkflow, type ScienceWorkerClient } from "../../../../packages/science/src/index.ts";
import { writeSampleMarker } from "../../../../packages/storage/src/index.ts";
import { sampleCalibration } from "../data.ts";
import { gallery } from "../gallery.ts";
import { paperLab } from "../paperLab.ts";
import type { ProjectHost, ProjectRuntime, UnmappedHandlers } from "./shared.ts";

/** What a sample needs of its project. `demoBusy` is set here: such a project cannot be closed. */
type SampleRuntimeKey = "projectId" | "root" | "project" | "demoBusy";

export type SamplesHost = ProjectHost<SampleRuntimeKey> & {
  hostDir: string;
  /** Opens the project in this directory, or returns it if it is open. */
  openProject: (root: string) => Pick<ProjectRuntime, SampleRuntimeKey>;
  science: ScienceWorkerClient;
};

// A sample project that is being opened, shared by every caller that asks for it meanwhile.
type SampleOpen = {
  promise: Promise<{ projectId: string; root: string; alreadyInitialized?: boolean }>;
  last: Omit<SampleProgress, "sample"> | null;
  listeners: Set<(frame: Omit<SampleProgress, "sample">) => void>;
};

export function samplesHandlers(host: SamplesHost) {
  /**
   * UX-01: the open of each sample kind that is in flight. A second caller awaits the same promise instead of racing it,
   * gets the last progress frame at once and every later one (one listener per caller that asked for progress).
   */
  const sampleOpens = new Map<SampleKind, SampleOpen>();

  return {
    unmapped: {
      "host.sample.open": async ({ conn, p }) => {
        const kind = typeof p.kind === "string" && p.kind.trim() ? p.kind.trim() : "oscillator";
        if (kind !== "oscillator" && kind !== "gallery" && kind !== "manuscript") {
          throw new ServiceError("INVALID_REQUEST", "Unsupported sample project kind: " + kind);
        }
        // UX-01 (#80): optional progress for the caller only. Not journaled; only the result below means ready.
        if (p.progressId !== undefined && !sampleProgressIdSchema.safeParse(p.progressId).success) {
          throw new ServiceError("INVALID_REQUEST", "progressId must be 1-64 characters of [A-Za-z0-9_-]");
        }
        const progressId = p.progressId as string | undefined;
        // This caller's frames go to its own connection only, under its own progressId.
        const listener = progressId
          ? (frame: Omit<SampleProgress, "sample">) =>
              conn.send({
                kind: "evt",
                streamId: progressId,
                topic: SAMPLE_PROGRESS_TOPIC,
                provisional: true,
                payload: { sample: kind, ...frame } satisfies SampleProgress,
              })
          : null;
        // A second caller while a sample is opening (another window, a retry after reconnect) joins the same open
        // instead of racing it: the oscillator would otherwise return a partial summary, the others a failed rename.
        let entry = sampleOpens.get(kind);
        if (entry) {
          if (listener) {
            entry.listeners.add(listener);
            if (entry.last) listener(entry.last);
          }
        } else {
          const fresh: SampleOpen = {
            promise: Promise.resolve({ projectId: "", root: "" }),
            last: null,
            listeners: new Set(listener ? [listener] : []),
          };
          const progress = (frame: Omit<SampleProgress, "sample">) => {
            fresh.last = frame;
            for (const send of fresh.listeners) {
              try {
                send(frame);
              } catch {
                // A caller that went away must not stop the open for the others.
              }
            }
          };
          fresh.promise = (async () => {
            if (kind === "manuscript") {
              const root = path.join(host.hostDir, "samples", "linked-manuscript-lab");
              progress({ stage: "preparing", step: 0, totalSteps: 1, sequence: 0 });
              await paperLab(root, host.science);
              const rt = host.openProject(root);
              return { projectId: rt.projectId, root };
            }
            if (kind === "gallery") {
              const root = path.join(host.hostDir, "samples", "scientific-artifact-gallery");
              progress({ stage: "preparing", step: 0, totalSteps: 1, sequence: 0 });
              await gallery(root, host.science);
              const rt = host.openProject(root);
              return { projectId: rt.projectId, root };
            }
            const sampleRoot = path.join(host.hostDir, "samples", "oscillator");
            const rt = host.openProject(sampleRoot);
            const markerPath = path.join(rt.project.dir, "sample-project.json");
            if (!fs.existsSync(markerPath)) {
              writeSampleMarker(rt.project, { schema: 2, kind: "oscillator", managedByHost: true });
            }
            rt.project.assertHealthy();
            progress({ stage: "preparing", step: 0, totalSteps: 4, sequence: rt.project.events.length });
            const beforeSum = rt.project.summary();
            const oscillatorReady = ["R1", "R2", "unit-error"].every(id => beforeSum.attempts.some(a => a.id === id));
            const alreadyInitialized = oscillatorReady && rt.project.results.has("CAL1");
            const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
            if (!marker.managedByHost || marker.kind !== "oscillator")
              throw new ServiceError("INVALID_REQUEST", "Unmanaged sample");
            const needsWork = !oscillatorReady || Boolean(p.rerun) || (!alreadyInitialized && marker.schema === 2);
            if (needsWork && rt.demoBusy) {
              throw new ServiceError("ATTEMPT_ACTIVE", "An experiment is already running in the sample project");
            }
            if (oscillatorReady && !alreadyInitialized && marker.schema === 2 && !rt.demoBusy) {
              rt.demoBusy = true;
              try {
                progress({
                  stage: "calibration",
                  attemptId: "CAL1",
                  step: 4,
                  totalSteps: 4,
                  sequence: rt.project.events.length,
                });
                await sampleCalibration(rt.project);
              } finally {
                rt.demoBusy = false;
              }
            }
            if ((!oscillatorReady || Boolean(p.rerun)) && !rt.demoBusy) {
              rt.demoBusy = true;
              try {
                progress({ stage: "run", attemptId: "R1", step: 1, totalSteps: 4, sequence: rt.project.events.length });
                await runOscillatorWorkflow(
                  rt.project,
                  { attemptId: "R1", stiffnessNm: 4, updateTarget: true },
                  host.science,
                );
                const sumAfterR1 = rt.project.summary();
                const r1Attempt = sumAfterR1.attempts.find(a => a.id === "R1");
                const r1Decided = Boolean(
                  r1Attempt && r1Attempt.review !== "pending" && r1Attempt.review !== undefined,
                );
                if (!sumAfterR1.accepted && !r1Decided) {
                  rt.project.reviewBinding({
                    projectId: rt.projectId,
                    requestId: "demo/accept-R1",
                    bindingId: defaultBindingId,
                    candidate: "R1",
                    decision: "Accepted",
                    expectedAccepted: null,
                    expectedTarget: sumAfterR1.target,
                  });
                }
                progress({
                  stage: "run",
                  attemptId: "unit-error",
                  step: 2,
                  totalSteps: 4,
                  sequence: rt.project.events.length,
                });
                await runOscillatorWorkflow(
                  rt.project,
                  { attemptId: "unit-error", stiffnessNm: 4, seedUnitError: true, updateTarget: false },
                  host.science,
                );
                progress({ stage: "run", attemptId: "R2", step: 3, totalSteps: 4, sequence: rt.project.events.length });
                await runOscillatorWorkflow(
                  rt.project,
                  { attemptId: "R2", stiffnessNm: 9, updateTarget: true },
                  host.science,
                );
                progress({
                  stage: "calibration",
                  attemptId: "CAL1",
                  step: 4,
                  totalSteps: 4,
                  sequence: rt.project.events.length,
                });
                await sampleCalibration(rt.project);
              } finally {
                rt.demoBusy = false;
              }
            }
            return { projectId: rt.projectId, root: rt.root, alreadyInitialized };
          })();
          sampleOpens.set(kind, fresh);
          // Cleared when the open ends either way, so a failed open never blocks the next one.
          void fresh.promise.then(
            () => sampleOpens.get(kind) === fresh && sampleOpens.delete(kind),
            () => sampleOpens.get(kind) === fresh && sampleOpens.delete(kind),
          );
          entry = fresh;
        }
        let opened: { projectId: string; root: string; alreadyInitialized?: boolean };
        try {
          opened = await entry.promise;
        } finally {
          if (listener) entry.listeners.delete(listener);
        }
        if (kind !== "oscillator") return { projectId: opened.projectId, root: opened.root };
        const rt = host.requireProject(opened.projectId);
        return {
          projectId: rt.projectId,
          root: rt.root,
          sequence: rt.project.events.length,
          summary: rt.project.summary(),
          sampleMarker: true,
          alreadyInitialized: Boolean(opened.alreadyInitialized),
        };
      },
      "project.demo": async ({ projectId }) => {
        const rt = host.requireProject(projectId);
        rt.project.assertHealthy();
        const markerPath = path.join(rt.project.dir, "sample-project.json");
        let validSampleMarker = false;
        if (fs.existsSync(markerPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(markerPath, "utf8")) as Record<string, unknown>;
            validSampleMarker =
              parsed?.kind === "oscillator" && (parsed?.managedByHost === true || parsed?.testFixture === true);
          } catch {
            validSampleMarker = false;
          }
        }
        if (!validSampleMarker) {
          throw new ServiceError(
            "INVALID_REQUEST",
            "Sample demo cannot write into a non-sample research project; use host.sample.open instead",
          );
        }
        if (rt.demoBusy) throw new ServiceError("ATTEMPT_ACTIVE", "An experiment is already running");
        rt.demoBusy = true;
        try {
          await runOscillatorWorkflow(
            rt.project,
            { attemptId: "R1", stiffnessNm: 4, updateTarget: true },
            host.science,
          );
          const sumAfterR1 = rt.project.summary();
          if (!sumAfterR1.accepted) {
            rt.project.reviewBinding({
              projectId: rt.projectId,
              requestId: "demo/accept-R1",
              bindingId: defaultBindingId,
              candidate: "R1",
              decision: "Accepted",
              expectedAccepted: null,
              expectedTarget: sumAfterR1.target,
            });
          }
          await runOscillatorWorkflow(
            rt.project,
            { attemptId: "unit-error", stiffnessNm: 4, seedUnitError: true, updateTarget: false },
            host.science,
          );
          await runOscillatorWorkflow(
            rt.project,
            { attemptId: "R2", stiffnessNm: 9, updateTarget: true },
            host.science,
          );
          return rt.project.summary();
        } finally {
          rt.demoBusy = false;
        }
      },
    } satisfies UnmappedHandlers,
  };
}
