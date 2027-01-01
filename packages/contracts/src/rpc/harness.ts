import { z } from "zod";
import type {
  ApprovalHistoryItem,
  ClientApprovalDecision,
  HarnessCapabilities,
  HarnessProbeResult,
  HarnessTransportKind,
  PermissionMode,
  ProposedPlan,
  QueuedTurnItem,
  RunningTurn,
  SessionRecord,
  ThreadLease,
  TokenUsage,
  TurnOutcome,
  WireRecord,
} from "../browser.ts";
import { returns, optional, text, requiredText, numeric, projectId, requestId, profileId } from "./shared.ts";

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

const approvalDecisions = ["allow-once", "allow-session", "deny"] as const satisfies ClientApprovalDecision[];

/** A session of an agent. An unknown one, also an empty one, has an answer of its own. A CLI user may write a number. */
const sessionId = z.union([z.string(), z.number()], { error: "sessionId is required" }).transform(String);
const permissionModes = ["supervised", "auto-edit", "auto", "full"] as const satisfies PermissionMode[];
/** Another language than these is no mistake: the agent gets no rule about it. */
const language = z.enum(["en", "ru"]).nullish().catch(undefined);

/** A turn for a session: it says what the agent may do, so nothing that is wrong or unknown counts as left out. */
const turn = {
  params: z.strictObject({
    projectId,
    requestId,
    sessionId,
    /** Empty: the host picks the ID. */
    turnId: optional(text("turnId")),
    /** The chat, whose saved messages get the answer. Empty means none, here and in the other texts. */
    threadId: optional(text("threadId")),
    taskId: optional(text("taskId")),
    prompt: z.union([z.string(), z.number()], { error: "prompt is required" }).transform(String),
    /** Left out: "research". With "plan" the agent may only propose a plan. */
    mode: optional(z.enum(["plan", "research", "review"], { error: "mode must be plan, research or review" })),
    /** The task changes files. With the Plan Gate it then needs an approved plan. */
    mutating: optional(z.boolean({ error: "mutating must be a boolean" })),
    approvedPlanId: optional(text("approvedPlanId")),
    /** The revision and digest that the user saw. With another one the plan does not count as approved. */
    approvedPlanRevision: optional(z.number({ error: "approvedPlanRevision must be a number" })),
    approvedPlanDigest: optional(text("approvedPlanDigest")),
    /** Left out: the model of the session. */
    pinnedModel: optional(text("pinnedModel")),
    agentLang: language,
    /** Only used with `agentLang`. */
    manuscriptLang: language,
    /** False: the answer comes when the turn has started. Left out it counts as true, only for a queued turn as false. */
    awaitCompletion: optional(z.boolean({ error: "awaitCompletion must be a boolean" })),
    /** Declared for its message: a session has its mode from its start. */
    permissionMode: z
      .null({ error: "permissionMode is not for a turn: it belongs to the start of the session" })
      .optional(),
  }),
  errors: [
    "PROJECT_NOT_OPEN",
    "HARNESS_UNAVAILABLE",
    "ATTEMPT_ACTIVE",
    "SANDBOX_DENIED",
    "MODEL_PIN_VIOLATION",
    "REQUEST_ID_REUSED",
    "RECOVERY_REQUIRED",
  ],
} as const;

/**
 * The stop must work: a wrong field is never refused, only a session that is not live. An unknown one is dropped. It may be
 * a misspelled `turnId`, and the running turn is stopped without it.
 */
const cancelTurn = returns<TurnCancelResult>()({
  params: z.object({
    projectId,
    sessionId: z.string(),
    /** The running turn is stopped, whatever this says. */
    turnId: z.string().optional(),
    /** How long the host waits for the end of the turn: 4 s if left out or not a number. */
    timeoutMs: z.number().optional().catch(undefined),
  }),
  normalize: ({ sessionId, turnId, ...fields }) => ({
    ...fields,
    sessionId: String(sessionId || ""),
    turnId: turnId && (typeof turnId === "string" || typeof turnId === "number") ? String(turnId) : undefined,
  }),
  errors: ["PROJECT_NOT_OPEN", "HARNESS_UNAVAILABLE", "RECOVERY_REQUIRED"],
});

export type SessionStartResult = {
  sessionId: string;
  /**
   * "live": the chat has had this session already, and the agent goes on. "resumed": the agent goes on with its conversation
   * in an earlier session of the chat. "new": it knows nothing of the chat.
   */
  origin: "new" | "live" | "resumed";
  /** The journal event of the start. */
  seq: number;
  profileId: string;
  model: string | null;
  requestedModel: string | null;
  /** What the agent said that it uses. Null if it did not say. */
  resolvedModel: string | null;
  modelSelectionVerified: boolean;
  modelVerificationReason?: string;
  /** What the session got, also if the client asked for no mode. */
  permissionMode: PermissionMode;
  effectiveTransport: HarnessTransportKind;
  capabilities: HarnessCapabilities;
  degradedControls: HarnessProbeResult["degradedControls"];
  cliVersion: string | null;
  bridgeVersion: string | null;
};

/** A session in the journal, live or not. */
export type SessionListItem = Omit<SessionRecord, "agentSessionId"> & { live: boolean; activeTurnId: string | null };

/** What a turn has at its end. */
type TurnEnd = {
  outcome: TurnOutcome;
  text: string;
  responseDigest: string;
  wireStreamId: string;
  requestedModel: string | null;
  resolvedModel: string | null;
  modelSelectionVerified: boolean;
  modelVerificationReason: string;
  effectiveModel: string;
  /** The requested model was not there, and the host took a verified one. */
  fallbackNotice: { from: string; to: string };
  proposedPlan: ProposedPlan;
  /** The turn carried out this plan. */
  approvedPlanId: string;
  executionPromptDigest: string;
  usage: TokenUsage;
  error: string;
  errorCode: string;
};

/** The end of the turn, or the status "running" for a client that does not wait for it. */
export type TurnSendResult = { sessionId: string; turnId: string; status?: "running" } & Partial<TurnEnd>;

/** The same if the turn could start at once. A queued one has no ID yet. */
export type TurnQueueResult = { sessionId: string } & Partial<
  TurnEnd & { turnId: string; status: "running" | "queued"; queueId: string; position: number }
>;

/**
 * "removed": the agent never gets the message, also not if its client repeats the request that queued it. "started": the
 * agent has got it already. "notQueued": it waits no more and was not sent, for example since its session was closed.
 */
export type TurnUnqueueResult = { sessionId: string; turnId: string; status: "removed" | "started" | "notQueued" };

/** "idle": there was no turn to stop. */
export type TurnCancelResult = { sessionId: string; status?: "idle"; turnId?: string; outcome?: TurnOutcome };

export type ApprovalDecideResult = {
  approvalId: string;
  sessionId: string;
  turnId: string;
  decision: ClientApprovalDecision;
  seq: number;
};

/** A step of a revised plan as a client sends it. */
export type PlanStepInput = z.output<typeof planStep>;

export const harnessMethods = {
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
  /** The events of the answer's stream come after it. An older host leaves out what it does not know. */
  "harness.events.subscribe": returns<{
    streamId: string;
    runningTurns?: RunningTurn[];
    queuedTurns?: QueuedTurnItem[];
    /** Why the chats of the project cannot be saved, or null. A change comes in the stream, as `chats.saving`. */
    chatsNotSaved?: string | null;
  }>()({
    params: z.object({
      projectId,
      /** Only the events and turns of this session. Empty means all. */
      sessionId: optional(text("sessionId")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Starts an agent, which can take many seconds. */
  "harness.session.start": returns<SessionStartResult>()({
    params: z.strictObject({
      projectId,
      requestId,
      /** Empty: the host picks the ID. */
      sessionId: optional(text("sessionId")),
      profileId,
      /**
       * The chat that the session is for. If it has a session with this agent, model and mode that still runs, that one is the
       * answer. Empty means none. Not with a session ID, a parent, a folder or a thread of the agent: these ask for a new one.
       */
      threadId: optional(text("threadId")),
      /** Blank means the default of the agent. */
      model: optional(text("model")),
      /** Left out: the default of the settings, but never more than the parent has. */
      permissionMode: optional(
        z.enum(permissionModes, { error: `permissionMode must be one of: ${permissionModes.join(", ")}` }),
      ),
      /** The session never gets more rights than this one. Empty is refused: without a parent there is no such limit. */
      parentSessionId: optional(
        text("parentSessionId").min(1, { error: "parentSessionId must not be empty; leave it out for no parent" }),
      ),
      /** Left out: the project folder. */
      worktreeId: z.uuid().optional(),
      cwd: optional(text("cwd").min(1, { error: "cwd must not be empty" })),
      /** Starts the agent also if it does not look logged in. */
      allowUnverifiedAuth: optional(z.boolean({ error: "allowUnverifiedAuth must be a boolean" })),
      /** A thread of the agent itself, to go on with. Empty means a new one. */
      resumeThreadId: optional(text("resumeThreadId")),
      /** Declared for its message. */
      isBlindReview: optional(z.literal(false, { error: "Only the host starts a blind reviewer (review.dispatch)" })),
    }),
    errors: [
      "PROJECT_NOT_OPEN",
      "CONFIG_CONFLICT",
      "UNAUTHORIZED",
      "HARNESS_UNAVAILABLE",
      "SANDBOX_DENIED",
      "APPROVAL_REQUIRED",
      "MODEL_SELECTION_REJECTED",
      "MODEL_SELECTION_MISMATCH",
      "REQUEST_ID_REUSED",
      "CORRUPT_STORE",
      "RECOVERY_REQUIRED",
    ],
  }),
  "harness.session.list": returns<{ sessions: SessionListItem[] }>()({
    params: z.object({ projectId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Ends the agent of a session that has nothing to do; with a turn this is ATTEMPT_ACTIVE. One that is not live is no error. */
  "harness.session.close": returns<{ closed: boolean }>()({
    params: z.object({ projectId, sessionId }),
    errors: ["PROJECT_NOT_OPEN", "ATTEMPT_ACTIVE"],
  }),
  /** A session runs one turn at a time: with another one this is ATTEMPT_ACTIVE. */
  "harness.turn.send": returns<TurnSendResult>()(turn),
  /** The turn starts after the running one and those that wait already. */
  "harness.turn.queue": returns<TurnQueueResult>()(turn),
  /** Stops the running turn first. If it does not end in time, the new one waits at the front of the queue. */
  "harness.turn.steer": returns<TurnQueueResult>()(turn),
  /** Takes a message out of the queue. An unknown one is no error, since its session may be closed by now. */
  "harness.turn.unqueue": returns<TurnUnqueueResult>()({
    params: z.object({ projectId, sessionId, turnId: requiredText("turnId") }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "harness.turn.interrupt": cancelTurn,
  "harness.turn.cancel": cancelTurn,
  /** A lease says that a client is at work with a session. */
  "harness.lease.acquire": returns<ThreadLease>()({
    params: z.object({ projectId, sessionId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "harness.lease.release": returns<{ released: boolean; remainingLeases: number }>()({
    params: z.object({ projectId, sessionId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "harness.wire.read": returns<{ records: WireRecord[] }>()({
    params: z.object({
      projectId,
      sessionId,
      /** Null counts as left out, here and in `limit`: older CLIs send it for a text that is no number. */
      afterSeq: optional(numeric("afterSeq")),
      /** 200 if left out. */
      limit: optional(numeric("limit")),
    }),
    errors: ["PROJECT_NOT_OPEN", "CORRUPT_STORE"],
  }),
  /** The events of the answer's stream come after it. */
  "harness.wire.subscribe": returns<{ streamId: string }>()({
    params: z.object({
      projectId,
      /** Empty means all sessions. */
      sessionId: optional(text("sessionId")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
};
