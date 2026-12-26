import { z } from "zod";
import {
  adversarialReviewSchema,
  bindingReviewCommandSchema,
  objectionDecisionSchema,
  reviewDispatchCommandSchema,
  ServiceError,
  validateCustomAcpProfile,
  validateEnvRef,
  validateScriptRunSpec,
  type ApprovalHistoryItem,
  type AttemptLifecycle,
  type AttemptTerminalRecord,
  type ClientApprovalDecision,
  type ConformanceSuiteReport,
  type CustomAcpProfileInput,
  type EventRecord,
  type FailureCode,
  type FrozenSnapshot,
  type HarnessDiagnosticRecord,
  type HarnessModelsResult,
  type HarnessProbeResult,
  type HarnessProfile,
  type HostConfig,
  type HostConfigPatch,
  type HostConfigSubscribeResult,
  type HostRecentProject,
  type HostRestoreReport,
  type KeychainStatus,
  type LogStreamName,
  type ProposedPlan,
  type Receipt,
  type reviewObjectionInputSchema,
  type ReviewVerdict,
  type RpcReqFrame,
  type RunningTurn,
  type SandboxGrant,
  type SandboxReport,
  type ScriptRunSpec,
  type TurnOutcome,
} from "./browser.ts";

/**
 * The RPC method map (R2, #62): what a host method takes, returns and refuses. The web client, the CLI and `HostClient`
 * take their types from it, and the host checks the params of these methods against it before it does anything else.
 *
 * Methods move here one by one; a method that is not in the map works as before, with untyped params and result. To
 * add one:
 * 1. Write down what every client sends today. The schema must accept all of it.
 * 2. Add an entry to `rpcMethods`. Use `optional()` for a field that may be left out. Unknown fields are dropped, never
 *    refused, so older and newer clients keep working. Declare `projectId` and `requestId` only if the method uses them;
 *    the host answers PROJECT_NOT_OPEN before it checks the other params of a method that declares `projectId`.
 * 3. Move its handler in `apps/server/src/handlers/` from `unmapped` to `mapped`; a method that one of the `rules` there
 *    takes gets a handler of its own. The compiler reports a missing handler, and a result that does not match.
 * 4. Add its rows to `INVALID` in `test/rpc-method-params.test.ts`, which does not compile without them.
 *
 * If only a local client may call the method, say so in `localOnly`: a check in the handler comes after that of the params.
 */

/** Marks the result type of a method. It is never set: results are not checked at runtime. */
type ResultType<R> = { readonly type: R };

export type RpcMethodSpec<P extends z.ZodObject, R> = {
  /**
   * The method is only for a client on this computer (IPC). The host refuses any other with UNAUTHORIZED and this
   * message, before it looks at the project and the params.
   */
  readonly localOnly?: string;
  readonly params: P;
  /** Turns another accepted form of the params into the one of `params`, before they are checked. */
  readonly normalize?: (fields: Record<string, unknown>) => Record<string, unknown>;
  /** The message of `INVALID_REQUEST`, for a schema whose own messages do not name the field. `details` has the issues. */
  readonly invalid?: string;
  /** The codes a client may want to handle, besides `RPC_COMMON_ERRORS`. */
  readonly errors: readonly FailureCode[];
  readonly result?: ResultType<R>;
};

/** Codes that any method can fail with. `TRANSPORT_ERROR` comes from the client, not from the host. */
export const RPC_COMMON_ERRORS: readonly FailureCode[] = [
  "INVALID_REQUEST",
  "UNAUTHORIZED",
  "SERVICE_ERROR",
  "TRANSPORT_ERROR",
];

const returns =
  <R>() =>
  <P extends z.ZodObject>(spec: Omit<RpcMethodSpec<P, R>, "result">): RpcMethodSpec<P, R> =>
    spec;

/** A field that may be left out. `null` counts as left out: the host has always read it that way. */
const optional = <T extends z.ZodType>(schema: T) => schema.nullish();
const text = (name: string) => z.string({ error: `${name} must be a string` });
/** Kept as it came, not trimmed. */
const requiredText = (name: string) =>
  z.string({ error: `${name} is required` }).refine(value => value.trim().length > 0, { error: `${name} is required` });

/**
 * Checks a field with a domain schema and keeps it as it came. The journal stores these fields untrimmed, and its
 * fingerprint of a request must not change, or a command repeated with the same `requestId` would be refused.
 */
const asSent = <T extends z.ZodType>(schema: T) =>
  z.custom<z.input<T>>().superRefine((value, ctx) => {
    for (const { message, path } of schema.safeParse(value).error?.issues ?? []) {
      ctx.addIssue({ code: "custom", message, path: [...path] });
    }
  });

/** A field that a function of the domain checks and normalizes. Its `ServiceError` becomes the issue. A client sends `I`. */
const checkedBy = <T, I = T>(validate: (value: unknown) => T) =>
  z.custom<I>().transform((value, ctx): T => {
    try {
      return validate(value);
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      ctx.addIssue({ code: "custom", message: error.message });
      return z.NEVER;
    }
  });

/** The ID of an open project, or its root directory (`adept host-close PROJECT`). */
const projectId = requiredText("projectId");
/** Identifies a retried command. Empty means that the host picks the ID. */
const requestId = optional(text("requestId"));

const planId = requiredText("planId");
const planStep = z.object(
  {
    /** Empty or left out: the host numbers the step. */
    id: optional(text("step id")),
    description: optional(text("step description")),
    targetFiles: optional(z.array(text("targetFiles entry"), { error: "step targetFiles must be a list of strings" })),
  },
  { error: "Each step must be an object" },
);
const noSteps = "Revised plan must contain at least one step";

const review = adversarialReviewSchema.shape;
const objection = objectionDecisionSchema.shape;

const attemptId = requiredText("attemptId");

/** Any text: an unknown profile has an answer of its own, also an empty one. */
const profileId = z.string({ error: "profileId is required" });

/** Never repeats what was sent: it may be a secret in the wrong field. */
const envRef = checkedBy(validateEnvRef);
const noSecret = "Secret value must be non-empty";

const approvalDecisions = ["allow-once", "allow-session", "deny"] as const satisfies ClientApprovalDecision[];

/** One open project in `host.projects.list`. */
export type HostProjectListItem = {
  projectId: string;
  root: string;
  linkedManuscriptLab: boolean;
  sequence: number;
  activeRuns: boolean;
  activeTurns: boolean;
  pendingInboxCount: number;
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
  /** The same object as the result of `project.inspect`, typed when that method moves to the map. */
  summary: Record<string, unknown>;
};

export type KeychainSetResult = { saved: true; envRef: string; status: KeychainStatus };

export type KeychainDeleteResult = {
  deleted: boolean;
  envRef: string;
  /** The key is also an environment variable of the host, which counts from now on. */
  fallbackWarning: string | null;
  status: KeychainStatus;
};

export type HarnessLiveProbeResult = {
  /** The real agent has answered. A conformance run never says so. */
  verified: boolean;
  outcome: TurnOutcome;
  resolvedModel: string | null;
  modelSelectionVerified: boolean;
  /** Null when nothing was recorded: the agent was removed or replaced meanwhile, or the host stops. */
  diagnostic: HarnessDiagnosticRecord | null;
};

export type ApprovalDecideResult = {
  approvalId: string;
  sessionId: string;
  turnId: string;
  decision: ClientApprovalDecision;
  seq: number;
};

/** A step of a revised plan as a client sends it. */
export type PlanStepInput = z.output<typeof planStep>;

/** What a reviewer would get from `review.dispatch`, shown to the user before it is sent. */
export type EvidencePacketPreview = {
  attemptId: string;
  bindingId: string;
  digest: string;
  artifactDigest: string;
  sourceDigest: string;
  inputRevision: string;
  sourceLength: number;
  sourceTruncated: boolean;
  maxSourceChars: number;
  checksCount: number;
  includedSections: string[];
  excludedSections: string[];
};

export type ReviewDispatchResult = {
  reviewId: string;
  attempt: string;
  bindingId: string;
  origin: "harness_dispatch";
  reviewerProfileId: string;
  requestedModel: string | null;
  resolvedModel: string | null;
  modelSelectionVerified: boolean;
  reviewerSessionId: string;
  reviewerTurnId: string;
  evidencePacketDigest: string;
  sourceTruncated: boolean;
  verdict: ReviewVerdict;
  summary: string;
  objections: z.output<typeof reviewObjectionInputSchema>[];
};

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

export const rpcMethods = {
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
  "host.config.get": returns<HostConfig>()({ params: z.object({}), errors: [] }),
  /** The fields of the patch may also come flat, beside each other; the types only offer `patch`. */
  "host.config.update": returns<HostConfig>()({
    params: z.object({
      /**
       * Not checked here. The host checks it together with the saved settings, and only after the question who may change
       * them: a WebSocket client that raises the ceiling or approves keys gets UNAUTHORIZED, whatever else is wrong.
       */
      patch: z.custom<HostConfigPatch>(),
      /** The revision that the user saw: another one is a CONFIG_CONFLICT. One that is not a number is not compared. */
      expectedRevision: optional(z.number()).catch(undefined),
    }),
    normalize: fields => ({ ...fields, patch: fields.patch ?? fields }),
    errors: ["CONFIG_CONFLICT", "SANDBOX_DENIED"],
  }),
  /** Takes over what an older window kept in its browser storage, once. */
  "host.config.migrateLocalStorage": returns<{ migrated: boolean; config: HostConfig }>()({
    params: z.object({
      /** Blank counts as left out. */
      reviewerHarness: optional(text("reviewerHarness")),
      /** Null or blank removes the pin; left out keeps it. */
      reviewerModelPin: optional(text("reviewerModelPin")),
      /** A language that the host does not know is not taken over. `languages` counts more than these three. */
      uiLang: optional(text("uiLang")),
      agentLang: optional(text("agentLang")),
      manuscriptLang: optional(text("manuscriptLang")),
      languages: optional(
        z.object(
          {
            ui: optional(text("languages.ui")),
            agent: optional(text("languages.agent")),
            manuscript: optional(text("languages.manuscript")),
          },
          { error: "languages must be an object" },
        ),
      ),
    }),
    errors: [],
  }),
  /** The events of the answer's stream come after it. */
  "host.config.subscribe": returns<HostConfigSubscribeResult>()({ params: z.object({}), errors: [] }),
  "host.config.unsubscribe": returns<{ unsubscribed: boolean }>()({
    /** Without a stream, or with an unknown one, nothing ends. */
    params: z.object({ streamId: optional(text("streamId")) }),
    errors: [],
  }),
  /** Which keys are stored and which agents use them, never their values. */
  "keychain.status": returns<KeychainStatus>()({ params: z.object({}), errors: [] }),
  "keychain.setLocal": returns<KeychainSetResult>()({
    localOnly: "Secret values cannot be written over WebSocket; use the desktop app or 'adept secret set <ENV_REF>'",
    params: z.object({
      envRef,
      value: z.string({ error: noSecret }).refine(value => value.trim().length > 0, { error: noSecret }),
    }),
    errors: ["KEYCHAIN_UNAVAILABLE"],
  }),
  "keychain.deleteLocal": returns<KeychainDeleteResult>()({
    localOnly: "Secrets cannot be deleted over WebSocket; use the desktop app or 'adept secret delete <ENV_REF>'",
    params: z.object({ envRef }),
    errors: ["KEYCHAIN_UNAVAILABLE"],
  }),
  "harness.catalog.list": returns<{ profiles: HarnessProfile[] }>()({ params: z.object({}), errors: [] }),
  /** The fields of the profile may also come flat, beside each other; the types only offer `profile`. */
  "harness.profile.register": returns<HarnessProfile>()({
    params: z.object({ profile: checkedBy<HarnessProfile, CustomAcpProfileInput>(validateCustomAcpProfile) }),
    normalize: fields => ({ ...fields, profile: fields.profile ?? fields }),
    errors: [],
  }),
  "harness.profile.remove": returns<{ removed: boolean }>()({ params: z.object({ profileId }), errors: [] }),
  /**
   * Ends the approval of the keys of an agent; false when there was none. It only takes away, so every client may call it.
   * Giving an approval is `host.config.update`, only for a client on this computer.
   */
  "harness.profile.revokeGrant": returns<{ revoked: boolean }>()({ params: z.object({ profileId }), errors: [] }),
  /** One result for `profileId`, `results` of all agents without it. */
  "harness.profile.probe": returns<HarnessProbeResult | { results: HarnessProbeResult[] }>()({
    params: z.object({
      /** Empty means all. */
      profileId: optional(text("profileId")),
      /** False: does not start the agent to ask for its version. */
      checkVersion: optional(z.boolean({ error: "checkVersion must be a boolean" })),
    }),
    errors: ["HARNESS_UNAVAILABLE"],
  }),
  /** The last checks of every agent, null for one that was never checked. */
  "harness.diagnostics.list": returns<{ diagnostics: Record<string, HarnessDiagnosticRecord | null> }>()({
    params: z.object({}),
    errors: [],
  }),
  /** Tests the protocol, by default with a mock agent. Only `harness.live.probe` asks the real one. */
  "harness.conformance.run": returns<{ report: ConformanceSuiteReport; diagnostic: HarnessDiagnosticRecord }>()({
    params: z.object({
      profileId,
      /** Not for a built-in agent: that one is never started here. */
      useProfileExecutable: optional(z.boolean({ error: "useProfileExecutable must be a boolean" })),
      /** At most 60 s. Below 1 s it counts as left out: 30 s. */
      timeoutMs: optional(z.number({ error: "timeoutMs must be a number" })),
    }),
    errors: ["HARNESS_UNAVAILABLE"],
  }),
  "harness.live.probe": returns<HarnessLiveProbeResult>()({
    params: z.object({
      projectId,
      profileId,
      /** Blank means the default of the agent. */
      model: optional(text("model")),
    }),
    errors: ["PROJECT_NOT_OPEN", "HARNESS_UNAVAILABLE", "APPROVAL_REQUIRED", "RECOVERY_REQUIRED"],
  }),
  "harness.models.resetHealth": returns<{ reset: true; profileId: string }>()({
    params: z.object({ profileId: profileId.min(1, { error: "profileId is required" }) }),
    errors: [],
  }),
  /** The models of one agent, or without `profileId` the kept models of all. */
  "harness.models.list": returns<HarnessModelsResult | { byProfile: Record<string, HarnessModelsResult> }>()({
    params: z.object({
      /** Empty means all. */
      profileId: optional(text("profileId")),
      /** Asks the agent also when its models are kept. */
      refresh: optional(z.boolean({ error: "refresh must be a boolean" })),
      timeoutMs: optional(z.number({ error: "timeoutMs must be a number" })),
    }),
    errors: ["HARNESS_UNAVAILABLE"],
  }),
  "harness.approval.list": returns<{ approvals: ApprovalHistoryItem[] }>()({
    params: z.object({
      projectId,
      /** Empty means no filter, here and in `sessionId`. */
      threadId: optional(text("threadId")),
      sessionId: optional(text("sessionId")),
    }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  "harness.approval.decide": returns<ApprovalDecideResult>()({
    params: z.object({
      projectId,
      requestId,
      approvalId: requiredText("approvalId"),
      decision: z.enum(approvalDecisions, { error: "Invalid approval decision" }),
      reason: optional(text("reason")),
    }),
    errors: ["PROJECT_NOT_OPEN", "REVIEW_CONFLICT", "APPROVAL_REVOKED", "REQUEST_ID_REUSED", "RECOVERY_REQUIRED"],
  }),
  "harness.plan.list": returns<{ plans: ProposedPlan[] }>()({
    params: z.object({
      projectId,
      /** Empty means no filter, here and in `threadId`. */
      sessionId: optional(text("sessionId")),
      threadId: optional(text("threadId")),
    }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  /** The host computes the scope of the approval itself: a scope, digest or permission sent by a client is dropped. */
  "harness.plan.approve": returns<ProposedPlan>()({
    params: z.object({
      projectId,
      planId,
      /** The live session that will execute the plan. Empty means the session that proposed it. */
      sessionId: optional(text("sessionId")),
      /** The revision and digest that the user saw: another one is a REVIEW_CONFLICT. */
      expectedRevision: optional(z.number({ error: "expectedRevision must be a number" })),
      expectedDigest: optional(text("expectedDigest")),
      approvedBy: optional(text("approvedBy")),
      reason: optional(text("reason")),
    }),
    errors: ["PROJECT_NOT_OPEN", "REVIEW_CONFLICT", "RECOVERY_REQUIRED"],
  }),
  "harness.plan.reject": returns<ProposedPlan>()({
    params: z.object({ projectId, planId, reason: optional(text("reason")) }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  "harness.plan.revise": returns<ProposedPlan>()({
    params: z.object({
      projectId,
      planId,
      steps: z.array(planStep, { error: noSteps }).min(1, { error: noSteps }),
      /** Blank keeps the current one, here and in `title`. */
      summary: optional(text("summary")),
      title: optional(text("title")),
    }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  /** The events of the answer's stream come after it. A host from before `runningTurns` does not send this field. */
  "harness.events.subscribe": returns<{ streamId: string; runningTurns?: RunningTurn[] }>()({
    params: z.object({
      projectId,
      /** Only the events and turns of this session. Empty means all. */
      sessionId: optional(text("sessionId")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** The one method that refuses unknown fields, as before the map. */
  "review.submit": returns<Receipt>()({
    params: bindingReviewCommandSchema,
    invalid: "Invalid binding review fields",
    errors: [
      "PROJECT_NOT_OPEN",
      "PROJECT_MISMATCH",
      "REVIEW_CONFLICT",
      "CANDIDATE_INELIGIBLE",
      "REQUEST_ID_REUSED",
      "RECOVERY_REQUIRED",
    ],
  }),
  "review.record": returns<EventRecord>()({
    params: z.object({
      projectId,
      requestId,
      reviewId: asSent(review.reviewId),
      attempt: asSent(review.attempt),
      bindingId: optional(asSent(review.bindingId)),
      /** Only looked at to refuse "harness_dispatch": the host records every review of this method as "manual_import". */
      origin: z.unknown().optional(),
      reviewerProfileId: asSent(review.reviewerProfileId),
      reviewerModel: optional(asSent(review.reviewerModel)),
      requestedModel: optional(asSent(review.requestedModel)),
      resolvedModel: optional(asSent(review.resolvedModel)),
      modelSelectionVerified: review.modelSelectionVerified,
      reviewerSessionId: optional(asSent(review.reviewerSessionId)),
      reviewerTurnId: optional(asSent(review.reviewerTurnId)),
      /** Empty counts as left out. */
      evidencePacketDigest: optional(z.literal("").or(review.evidencePacketDigest.unwrap())),
      verdict: review.verdict,
      summary: asSent(review.summary),
      evidenceDigests: optional(review.evidenceDigests.unwrap()),
      objections: optional(asSent(review.objections.unwrap())),
    }),
    invalid: "Invalid AdversarialReview payload",
    errors: ["PROJECT_NOT_OPEN", "ATTEMPT_NOT_FOUND", "REQUEST_ID_REUSED", "RECOVERY_REQUIRED"],
  }),
  "review.packet.preview": returns<EvidencePacketPreview>()({
    params: z.object({
      projectId,
      attempt: requiredText("attempt"),
      /** Blank means the default binding. */
      bindingId: optional(text("bindingId")),
    }),
    errors: ["PROJECT_NOT_OPEN", "CORRUPT_STORE", "RECOVERY_REQUIRED"],
  }),
  "review.dispatch": returns<ReviewDispatchResult>()({
    params: reviewDispatchCommandSchema.extend({
      projectId,
      requestId,
      /** Blank or left out: the reviewer in the host settings. */
      reviewerProfileId: optional(z.string().trim().max(128)),
    }),
    invalid: "Invalid review.dispatch fields",
    errors: [
      "PROJECT_NOT_OPEN",
      "HARNESS_UNAVAILABLE",
      "REVIEW_CONFLICT",
      "REQUEST_ID_REUSED",
      "CORRUPT_STORE",
      "RECOVERY_REQUIRED",
    ],
  }),
  "review.objection.decide": returns<EventRecord>()({
    params: z.object({
      projectId,
      requestId,
      objectionId: asSent(objection.objectionId),
      reviewId: asSent(objection.reviewId),
      status: objection.status,
      reason: asSent(objection.reason),
      /** Empty counts as left out. */
      resolvedByAttempt: optional(z.literal("").or(asSent(objection.resolvedByAttempt.unwrap()))),
    }),
    invalid: "Invalid ObjectionDecided payload",
    errors: ["PROJECT_NOT_OPEN", "REVIEW_CONFLICT", "ATTEMPT_NOT_FOUND", "REQUEST_ID_REUSED", "RECOVERY_REQUIRED"],
  }),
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
};

type RpcMethodMap = typeof rpcMethods;

/** The name of a method in the map. */
export type RpcMethod = keyof RpcMethodMap;

/** The params of a method as its handler gets them, checked. */
export type RpcParamsOf<M extends RpcMethod> = z.output<RpcMethodMap[M]["params"]>;

export type RpcResultOf<M extends RpcMethod> = NonNullable<RpcMethodMap[M]["result"]>["type"];

/** A method name that is not in the map: `never` for one that is, so the untyped `request()` does not take it. */
export type UnmappedRpcMethod<M extends string> = M extends RpcMethod ? never : M;

export type RpcMeta = NonNullable<RpcReqFrame["meta"]>;

type RpcInputOf<M extends RpcMethod> = z.input<RpcMethodMap[M]["params"]>;

/** What a client passes to `request()` after the method name. A required `projectId` goes into `params` or `meta`. */
export type RpcRequestArgs<M extends RpcMethod> =
  RpcInputOf<M> extends { projectId: string }
    ? | [params: RpcInputOf<M>, meta?: RpcMeta]
      | [params: Omit<RpcInputOf<M>, "projectId"> & { projectId?: string }, meta: RpcMeta & { projectId: string }]
    : Record<string, never> extends RpcInputOf<M>
      ? [params?: RpcInputOf<M>, meta?: RpcMeta]
      : [params: RpcInputOf<M>, meta?: RpcMeta];

export function isRpcMethod(method: string): method is RpcMethod {
  return Object.hasOwn(rpcMethods, method);
}

/**
 * Checks the params of a request and returns them, or throws `INVALID_REQUEST`. `projectId` and `requestId` may come in
 * `meta` or in `params`; `meta` wins, and then the field in `params` is not looked at.
 */
export function parseRpcParams<M extends RpcMethod>(
  method: M,
  params: unknown,
  meta?: { projectId?: unknown; requestId?: unknown } | null,
): RpcParamsOf<M> {
  const given = params ?? {};
  if (typeof given !== "object" || Array.isArray(given)) {
    throw new ServiceError("INVALID_REQUEST", `${method}: params must be an object`);
  }
  const spec: RpcMethodSpec<z.ZodObject, unknown> = rpcMethods[method];
  const sent = given as Record<string, unknown>;
  const fields = spec.normalize?.(sent) ?? sent;
  const parsed = spec.params.safeParse({
    ...fields,
    projectId: meta?.projectId ?? fields.projectId,
    requestId: meta?.requestId ?? fields.requestId,
  });
  if (!parsed.success) {
    const { issues } = parsed.error;
    throw new ServiceError("INVALID_REQUEST", spec.invalid ?? issues[0].message, issues);
  }
  return parsed.data as RpcParamsOf<M>;
}
