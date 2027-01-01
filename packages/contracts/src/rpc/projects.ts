import { environmentCommand, type EnvironmentReply } from "../notebook.ts";
import {
  parameterSetting,
  snapshotName,
  batchSchema,
  type NotebookEnvironment,
  type NotebookRun,
} from "../notebook.ts";
import { notebookChunk, notebookLimit, notebookSaveSchema, type NotebookVersion } from "../notebook.ts";
import { z } from "zod";
import {
  identifier,
  type AttemptOutcome,
  type AttemptTerminalRecord,
  type DecisionHistoryEntry,
  type DecisionStatus,
  type EventRecord,
  type FrozenSnapshot,
  type HostRecentProject,
  type HostRestoreReport,
  type InboxState,
  type provenance,
  type Receipt,
  type ReproducibilitySpec,
  type ReproducibilityVerification,
  type ResultManifestV2Check,
  type SampleKind,
  type SandboxReport,
  type StaleExplanation,
  type VerificationCheck,
} from "../browser.ts";
import { returns, optional, text, requiredText, projectId, unsubscribe } from "./shared.ts";

/** An attempt in `ProjectSummary`. The fields from `artifactDigest` to `checks` are only there with a result. */
export type AttemptSummary = {
  id: string;
  bindingId: string;
  bindingTarget: string;
  bindingAccepted: string | null;
  /** `complete` means that there is a result. */
  execution: "complete" | "incomplete" | AttemptOutcome;
  freshness: "current" | "stale";
  /** Null without a result and a decision. */
  review: DecisionStatus | "pending" | null;
  /** Of the decision in force, so null after its withdrawal. */
  receipt: Receipt | null;
  /** All decisions on this attempt and their withdrawals, oldest first. Only there once it was decided. */
  decisionHistory?: DecisionHistoryEntry[];
  /** The accepted attempt of its binding. */
  published: boolean;
  artifactDigest?: string;
  manifestSchema?: 2;
  primaryValue?: number | null;
  primaryUnit?: string | null;
  primaryLabel?: string;
  reproducibility?: ReproducibilitySpec;
  checks?: ResultManifestV2Check[];
  verifications?: VerificationCheck[];
  staleExplanation?: StaleExplanation;
  reproducibilityVerifications?: ReproducibilityVerification[];
  terminal?: AttemptTerminalRecord;
  snapshot?: FrozenSnapshot;
  sandbox?: SandboxReport;
};

/** The state of a project: the answer of `project.inspect` and `project.demo`, and a part of other answers. */
export type ProjectSummary = {
  projectId: string;
  /** The default binding, which `target` and `accepted` belong to. */
  bindingId: string;
  /** How many events the journal has. */
  sequence: number;
  /** Empty before the first run. */
  target: string;
  accepted: string | null;
  attempts: AttemptSummary[];
};

export type JournalSubscribeResult = {
  streamId: string;
  projectId: string;
  /** The first events after `afterSequence`. The others come as events of the stream. */
  events: EventRecord[];
  sequence: number;
  hasMore: boolean;
  nextAfter: number;
  snapshot?: ProjectSummary;
};

export type JournalVerifyResult = {
  ok: true;
  projectId: string;
  sequence: number;
  objectsVerified: number;
  totalBytes: number;
  lastOpenMode: "incremental" | "rebuilt";
  replayedIntoIndex: number;
};

/** One open project in `host.projects.list`. */
export type HostProjectListItem = {
  projectId: string;
  root: string;
  /** Only of a tutorial project that the host has made. A window calls it by a name of its own, not by its folder. */
  sampleKind?: SampleKind;
  linkedManuscriptLab: boolean;
  sequence: number;
  activeRuns: boolean;
  activeTurns: boolean;
  pendingInboxCount: number;
  /** Whether the host trusts this project for unsandboxed hardened git inspection (#53). */
  trusted: boolean;
};

export type HostProjectsListResult = {
  projects: HostProjectListItem[];
  recent: HostRecentProject[];
  restore: HostRestoreReport;
  /** Why the remembered list of projects could not be read or written. */
  registryError?: string;
};

export type HostProjectsOpenResult = {
  projectId: string;
  root: string;
  sequence: number;
  summary: ProjectSummary;
  /** Whether the host trusts this project for unsandboxed hardened git inspection (#53). */
  trusted: boolean;
};

export type HostProjectTrustSetResult = {
  projectId: string;
  root: string;
  trusted: boolean;
};

export const projectsMethods = {
  "host.projects.list": returns<HostProjectsListResult>()({
    params: z.object({}),
    errors: ["RECOVERY_REQUIRED"],
  }),
  "host.projects.open": returns<HostProjectsOpenResult>()({
    params: z.object({
      /** An absolute path on the computer of the host, by the same rules as `workspaceRoot` of `exec.run.start`. */
      root: requiredText("root path"),
      /** Open only a directory that already holds a project; without it the host creates one. */
      mustExist: optional(z.boolean({ error: "mustExist must be a boolean" })),
      /** Not `optional()`: a null here was refused before the map too. */
      expectedProjectId: text("expectedProjectId").optional(),
    }),
    errors: [
      "PROJECT_NOT_FOUND",
      "PROJECT_MISMATCH",
      "PROJECT_LOCKED",
      "PROJECT_ID_CONFLICT",
      "PROJECT_TOO_NEW",
      "PROJECT_HAS_LINK",
      "CORRUPT_STORE",
      "RECOVERY_REQUIRED",
    ],
  }),
  "host.projects.close": returns<{ closed: string }>()({
    params: z.object({ projectId }),
    errors: ["PROJECT_NOT_OPEN", "ATTEMPT_ACTIVE", "RECOVERY_REQUIRED"],
  }),
  /** Marks an open project as trusted or untrusted in `<hostDir>/trust.json` (#53). */
  "host.projects.trust.set": returns<HostProjectTrustSetResult>()({
    params: z.strictObject({
      projectId,
      trusted: z.boolean({ error: "trusted must be a boolean" }),
    }),
    errors: ["PROJECT_NOT_OPEN", "SERVICE_ERROR"],
  }),
  /** The items of all open projects. */
  "host.inbox.list": returns<InboxState>()({ params: z.object({}), errors: ["RECOVERY_REQUIRED"] }),
  /** The events of the answer's stream come after it. */
  "host.inbox.subscribe": returns<InboxState & { streamId: string }>()({
    params: z.object({}),
    errors: ["RECOVERY_REQUIRED"],
  }),
  "project.inspect": returns<ProjectSummary>()({
    params: z.object({ projectId }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  /** One file with the journal and all objects, up to 64 MB. The path must be absolute, as in `host.projects.open`. */
  "project.export": returns<{ exported: string }>()({
    localOnly: "Local only",
    params: z.object({ projectId, dest: requiredText("dest path") }),
    errors: ["PROJECT_NOT_OPEN", "RESOURCE_LIMIT_EXCEEDED", "CORRUPT_STORE", "RECOVERY_REQUIRED"],
  }),
  /** A new directory with a copy of the project, which only `project.importDirectory` reads. The path must be absolute. */
  "project.exportDirectory": returns<{ dest: string }>()({
    localOnly: "Local only",
    params: z.object({ projectId, dest: requiredText("dest path") }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Makes a project directory from such a copy. It does not open the project. Both paths must be absolute. */
  "project.importDirectory": returns<{ dest: string }>()({
    localOnly: "Local only",
    params: z.object({ src: requiredText("src path"), dest: requiredText("dest path") }),
    errors: ["CORRUPT_STORE", "PROJECT_TOO_NEW"],
  }),
  "environment.manage": returns<EnvironmentReply>()({
    localOnly: "Local only",
    params: z.strictObject({ projectId, command: environmentCommand }),
    errors: ["PROJECT_NOT_OPEN", "UNAUTHORIZED", "INVALID_REQUEST", "CONFIG_CONFLICT"],
  }),
  "notebook.session": returns<import("../notebook.ts").KernelSession | null>()({
    params: z.strictObject({ projectId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "environment.list": returns<{ trusted: boolean; profiles: NotebookEnvironment[] }>()({
    params: z.strictObject({ projectId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "notebook.run": returns<NotebookRun>()({
    params: batchSchema.extend({ projectId, requestId: z.uuid() }),
    errors: ["PROJECT_NOT_OPEN", "CONFIG_CONFLICT", "INVALID_REQUEST", "UNAUTHORIZED", "REQUEST_ID_REUSED"],
  }),
  "notebook.runs": returns<NotebookRun[]>()({
    params: z.strictObject({ projectId, versionId: z.uuid() }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "notebook.result": returns<NotebookRun>()({
    params: z.strictObject({ projectId, versionId: z.uuid(), runId: z.uuid() }),
    errors: ["PROJECT_NOT_OPEN", "INVALID_REQUEST"],
  }),
  "notebook.propose": returns<{ attemptId: string; bindingId: string }>()({
    params: z.strictObject({
      projectId,
      versionId: z.uuid(),
      runId: z.uuid(),
      requestId: z.uuid(),
      replaces: z
        .string()
        .regex(/^NB-[a-f0-9-]{36}$/)
        .optional(),
    }),
    errors: ["PROJECT_NOT_OPEN", "UNAUTHORIZED", "INVALID_REQUEST", "CONFIG_CONFLICT", "REQUEST_ID_REUSED"],
  }),
  "notebook.capture": returns<NotebookVersion>()({
    params: z.strictObject({
      projectId,
      versionId: z.uuid(),
      runId: z.uuid(),
      requestId: z.uuid(),
      name: snapshotName.optional(),
      parameter: parameterSetting.optional(),
    }),
    errors: ["PROJECT_NOT_OPEN", "INVALID_REQUEST", "REQUEST_ID_REUSED"],
  }),
  "notebook.cancel": returns<boolean>()({
    params: z.strictObject({ projectId, runId: z.uuid() }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "notebook.history": returns<NotebookVersion[]>()({
    params: z.strictObject({ projectId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "notebook.upload": returns<number>()({
    params: z.strictObject({
      projectId,
      uploadId: z.uuid(),
      offset: z
        .number()
        .int()
        .nonnegative()
        .max(notebookLimit - notebookChunk),
      base64: z
        .string()
        .min(1)
        .max(Math.ceil(notebookChunk / 3) * 4),
    }),
    errors: ["PROJECT_NOT_OPEN", "CONFIG_CONFLICT", "INVALID_REQUEST"],
  }),
  "notebook.discard": returns<boolean>()({
    params: z.strictObject({ projectId, uploadId: z.uuid() }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "notebook.save": returns<NotebookVersion>()({
    params: notebookSaveSchema.extend({ projectId, uploadId: z.uuid(), requestId: z.uuid() }),
    errors: ["PROJECT_NOT_OPEN", "CONFIG_CONFLICT", "INVALID_REQUEST", "REQUEST_ID_REUSED"],
  }),
  "notebook.read": returns<string>()({
    params: z.strictObject({
      projectId,
      eventId: z.uuid(),
      offset: z
        .number()
        .int()
        .nonnegative()
        .max(notebookLimit - 1),
    }),
    errors: ["PROJECT_NOT_OPEN", "CONFIG_CONFLICT"],
  }),
  "project.notebook": returns<({ id: string } & ReturnType<typeof provenance>)[]>()({
    params: z.object({}),
    errors: [],
  }),
  /** The later pages and the new events come after the answer, in the order of the journal. */
  "journal.subscribe": returns<JournalSubscribeResult>()({
    params: z.object({
      projectId,
      /** How many events the client has. Left out or null, also for a NaN: none. */
      afterSequence: optional(z.number({ error: "afterSequence must be a number" })),
      includeSnapshot: optional(z.boolean({ error: "includeSnapshot must be a boolean" })),
    }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  /** The decision or withdrawal that a request made, null if there is none: the client asks after it got no answer. */
  "journal.receipt": returns<Receipt | null>()({
    looksUpRequestId: true,
    params: z.object({ projectId, requestId: z.custom<string>(identifier, { error: "Missing request ID" }) }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  "journal.verify": returns<JournalVerifyResult>()({
    params: z.object({ projectId }),
    errors: ["PROJECT_NOT_OPEN", "CORRUPT_STORE", "RECOVERY_REQUIRED"],
  }),
  "journal.unsubscribe": unsubscribe,
  "harness.events.unsubscribe": unsubscribe,
  "harness.wire.unsubscribe": unsubscribe,
};
