import { z } from "zod";
import {
  validateScriptRunSpec,
  type AttemptLifecycle,
  type AttemptTerminalRecord,
  type FrozenSnapshot,
  type LogStreamName,
  type SandboxGrant,
  type SandboxReport,
  type ScriptRunSpec,
} from "../browser.ts";
import { returns, optional, text, requiredText, checkedBy, numeric, projectId } from "./shared.ts";

const attemptId = requiredText("attemptId");
const jobId = requiredText("jobId");

export type ExecRunStartResult = {
  attemptId: string;
  /** The journal event that recorded the request, before the process started. */
  seq: number;
  lifecycle: AttemptLifecycle;
  pid: number;
  snapshot: FrozenSnapshot;
  grant: SandboxGrant;
  sandbox: SandboxReport;
};

export type ExecRunStatus = {
  attemptId: string;
  lifecycle: AttemptLifecycle;
  /** Null when the attempt is not running. */
  pid: number | null;
  target: string;
  source: string;
  environment: string;
  snapshot: FrozenSnapshot | null;
  grant: SandboxGrant | null;
  sandbox: SandboxReport | null;
  terminal: AttemptTerminalRecord | null;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutCommittedBytes: number;
  stderrCommittedBytes: number;
  chunkCount: number;
};

export type ExecRunLogs = {
  attemptId: string;
  stream: LogStreamName;
  byteOffset: number;
  nextOffset: number;
  totalBytes: number;
  committedBytes: number;
  /** The page ends after the bytes that are in the journal. */
  provisional: boolean;
  text: string;
};

/** The last log job of a project. */
export type LogJob = {
  id: string;
  state: string;
  pid: number;
  /** The process that the worker has started, 0 until it is known. */
  grandchild: number;
  /** Counted at the end of the job. */
  lines: number;
};

export type LogLines = { from: number; total: number; next: number; lines: string[] };

export const execMethods = {
  /**
   * The specification names its attempt and request itself: a `requestId` in `meta` or beside `spec` is not looked at. It
   * may also come flat, its fields beside `projectId`; the types only offer `spec`.
   */
  "exec.run.start": returns<ExecRunStartResult>()({
    params: z.object({
      projectId,
      spec: checkedBy<ScriptRunSpec>(validateScriptRunSpec),
      /**
       * Left out: the project folder. Otherwise an absolute path on the computer of the host, which refuses any other by
       * the rules of its own platform: on Windows the drive or the network share must be there too.
       */
      workspaceRoot: optional(text("workspaceRoot").min(1, { error: "workspaceRoot must not be empty" })),
    }),
    normalize: fields => ({ ...fields, spec: fields.spec ?? fields }),
    errors: [
      "PROJECT_NOT_OPEN",
      "ATTEMPT_UNCERTAIN",
      "ATTEMPT_ACTIVE",
      "SANDBOX_DENIED",
      "REQUEST_ID_REUSED",
      "CORRUPT_STORE",
      "RECOVERY_REQUIRED",
    ],
  }),
  "exec.run.status": returns<ExecRunStatus>()({
    params: z.object({ projectId, attemptId }),
    errors: ["PROJECT_NOT_OPEN", "ATTEMPT_NOT_FOUND", "RECOVERY_REQUIRED"],
  }),
  /** The host refuses a range outside its limits with INVALID_REQUEST too. */
  "exec.run.logs": returns<ExecRunLogs>()({
    params: z.object({
      projectId,
      attemptId,
      stream: optional(z.enum(["stdout", "stderr"], { error: "Stream must be stdout or stderr" })),
      byteOffset: optional(z.number({ error: "byteOffset must be a number" })),
      maxBytes: optional(z.number({ error: "maxBytes must be a number" })),
    }),
    errors: ["PROJECT_NOT_OPEN", "ATTEMPT_NOT_FOUND", "CORRUPT_STORE", "RECOVERY_REQUIRED"],
  }),
  "exec.run.cancel": returns<ExecRunStatus>()({
    params: z.object({ projectId, attemptId }),
    errors: ["PROJECT_NOT_OPEN", "ATTEMPT_NOT_FOUND", "CANCEL_BLOCKED", "RECOVERY_REQUIRED"],
  }),
  /** What the sandbox of this computer can enforce. */
  "exec.sandbox.probe": returns<SandboxReport>()({ params: z.object({ projectId }), errors: ["PROJECT_NOT_OPEN"] }),
  /** Starts a job that only writes lines, for benchmarks. The host refuses a number outside its limits. */
  "jobs.load": returns<LogJob>()({
    params: z.object({
      projectId,
      /** Null counts as left out here and in `jobs.lines`: older CLIs send it for a text that is no number. */
      count: optional(numeric("count")),
      delay: optional(numeric("delay")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "jobs.status": returns<LogJob | null>()({ params: z.object({ projectId }), errors: ["PROJECT_NOT_OPEN"] }),
  "jobs.lines": returns<LogLines>()({
    params: z.object({
      projectId,
      jobId,
      from: optional(numeric("from")),
      limit: optional(numeric("limit")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "jobs.cancel": returns<LogJob>()({ params: z.object({ projectId, jobId }), errors: ["PROJECT_NOT_OPEN"] }),
};
