import { z } from "zod";
import {
  adversarialReviewSchema,
  bindingReviewCommandSchema,
  CALIBRATION_MODELS,
  identifier,
  objectionDecisionSchema,
  reviewDispatchCommandSchema,
  sampleKindSchema,
  sampleProgressIdSchema,
  scientificTableSchema,
  ServiceError,
  sha256Schema,
  SYMBOL_ASSUMPTIONS,
  UNCERTAINTY_DISTRIBUTIONS,
  validateCustomAcpProfile,
  validateEnvRef,
  validateScriptRunSpec,
  verificationCheckSchema,
  type AdversarialReview,
  type ApprovalHistoryItem,
  type ArtifactContent,
  type AttemptLifecycle,
  type AttemptOutcome,
  type AttemptTerminalRecord,
  type CalibrationFitResult,
  type CalibrationReport,
  type ComparisonAttemptSide,
  type ClientApprovalDecision,
  type ComparisonReport,
  type ConformanceSuiteReport,
  type CustomAcpProfileInput,
  type DataOperation,
  type DatasetColumn,
  type DatasetDescriptor,
  type Decision,
  type EventRecord,
  type FailureCode,
  type FrozenSnapshot,
  type GraphEdge,
  type GraphNode,
  type GraphSnapshot,
  type HarnessCapabilities,
  type HarnessDiagnosticRecord,
  type HarnessModelsResult,
  type HarnessProbeResult,
  type HarnessProfile,
  type HarnessTransportKind,
  type HostConfig,
  type HostConfigPatch,
  type HostConfigSubscribeResult,
  type HostRecentProject,
  type HostRestoreReport,
  type IdentityCasResult,
  type InboxState,
  type KeychainStatus,
  type LineageChain,
  type LogStreamName,
  type PermissionMode,
  type PlotQueryResult,
  type OscillatorCasResult,
  type ProposedPlan,
  type provenance,
  type Receipt,
  type ReproducibilitySpec,
  type ReproducibilityVerification,
  type ResearchThread,
  type ResultManifest,
  type ResultManifestV2Check,
  type ReviewObjection,
  type reviewObjectionInputSchema,
  type ReviewVerdict,
  type RpcReqFrame,
  type RunningTurn,
  type SampleKind,
  type SandboxGrant,
  type SandboxReport,
  type ScienceEnvironment,
  type ScriptRunSpec,
  type SessionRecord,
  epistemicNodeRecordSchema,
  type EpistemicNodeRecord,
  type StaleExplanation,
  type TablePage,
  type TableStatistics,
  type TerminalReplay,
  type TerminalSessionInfo,
  type ThreadLease,
  type ThreadMessageItem,
  type ThreadTriageBucket,
  type TokenUsage,
  type TurnOutcome,
  type TypedArtifactRef,
  type UncertaintyReport,
  type UnitAuditResult,
  type UnitsCheckResult,
  type VerificationCheck,
  type WireRecord,
  type WorkspaceDiffResult,
  type WorkspaceFileContent,
  type WorkspaceFileEntry,
  type WorkspaceGitStatus,
} from "./browser.ts";
import type { ManuscriptBinding, ManuscriptIssue } from "./paper.ts";
import {
  bindingInput,
  documentInput,
  logicalId,
  sourceInput,
  type CitationRecord,
  type ManuscriptDocument,
} from "./paperInput.ts";
import { citationPreview, collectionPreview, materialPreview, zoteroConnection, zoteroKey } from "./zoteroInput.ts";

/**
 * The RPC method map (R2, #62): what a host method takes, returns and refuses. The web client, the CLI and `HostClient`
 * take their types from it, and the host checks the params of a request against it before it does anything else.
 *
 * It has every method of the host but `host.hello`, which signs a client in, and the host refuses any other name. To add
 * a method:
 * 1. Write down what every client sends today. The schema must accept all of it.
 * 2. Add an entry to `rpcMethods`. Use `optional()` for a field that may be left out. Unknown fields are dropped, so older
 *    and newer clients keep working. A method refuses them (`z.strictObject`) if without the field it would do something
 *    else than the client meant: calculate, save or export another thing, or, with a misspelled `permissionMode`, give an
 *    agent more rights. Declare `projectId` and `requestId` only if the method uses them, any client may send them anyway;
 *    the host answers PROJECT_NOT_OPEN before it checks the other params of a method that declares `projectId`.
 * 3. Add its handler to the table of its family in `apps/server/src/handlers/`. The compiler reports a missing handler,
 *    and a result that does not match.
 * 4. Add its rows to `INVALID` in `test/rpc-method-params.test.ts`, which does not compile without them.
 *
 * A client that knows the name of a method only at runtime calls it with `requestByName`, without types.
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
  /** The `requestId` in the params is a value that the method looks up, not the ID of the request: `meta` has no say. */
  readonly looksUpRequestId?: true;
  /** The codes a client may want to handle, besides `RPC_COMMON_ERRORS`. */
  readonly errors: readonly FailureCode[];
  readonly result?: ResultType<R>;
};

/**
 * Codes that any method can fail with. `TRANSPORT_ERROR` says that the host is lost or stopping. Only `zotero.*` has it for
 * something else, and then with `ZoteroUnreachable` as `details`: the host is there, and Zotero does not answer.
 */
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
/** The `error` of a strict object, which would also stand for an unknown field. */
const notAnObject = (message: string) => (issue: { code: string }) =>
  issue.code === "invalid_type" ? message : undefined;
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

/**
 * A number of a calculation or of a page. A CLI user can send it as text. Nothing else is converted, also not null, which
 * is how JSON writes NaN: a calculation must never run with a value that the client did not send. For the same reason a
 * number that may be left out is `.optional()` and not `optional()`, unless null means something of its own.
 */
const numeric = (name: string) =>
  z.custom<number>().transform((value: unknown, ctx): number => {
    const n = typeof value === "string" && value.trim() ? Number(value) : value;
    if (typeof n === "number" && Number.isFinite(n)) return n;
    ctx.addIssue({ code: "custom", message: `${name} must be a number` });
    return z.NEVER;
  });

/** A mass or a stiffness: the worker would divide by 0, or answer for two negative ones. */
const positive = (name: string) => numeric(name).pipe(z.number().positive({ error: `${name} must be above 0` }));

/** One of `values`, in upper or lower case. */
const oneOf = <T extends string>(name: string, values: readonly T[]) =>
  z.custom<T>().transform((value: unknown, ctx): T => {
    const found = typeof value === "string" && values.find(v => v.toLowerCase() === value.toLowerCase());
    if (found) return found;
    ctx.addIssue({ code: "custom", message: `${name} must be one of: ${values.join(", ")}` });
    return z.NEVER;
  });

/** A text that a CLI user may write as a number in JSON: `{"attemptId": 1}`, `{"lhs": "x/x", "rhs": 1}`. */
const textOrNumber = (name: string) =>
  z.union([z.string(), z.number()], { error: `${name} must be a string` }).transform(String);
const requiredTextOrNumber = (name: string) =>
  z
    .union([z.string(), z.number()], { error: `${name} is required` })
    .transform(String)
    .pipe(requiredText(name));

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
const jobId = requiredText("jobId");
/** Any text: an unknown terminal has an answer of its own, also an empty one. */
const terminalId = z.string({ error: "terminalId is required" });
const outputStreamId = z.string({ error: "streamId is required" }).min(1, { error: "streamId is required" });
const maxChars = optional(z.number({ error: "maxChars must be a number" }));
/** Which artifact. A client may send the whole entry of `graph.artifacts.list`. */
const artifactKey = { attemptId: text("attemptId"), artifactId: text("artifactId"), digest: text("digest") };
/** An unknown value is no mistake: no node has it. Empty means any. */
const filter = (name: string) => optional(text(name));

/** Any text: an unknown profile has an answer of its own, also an empty one. */
const profileId = z.string({ error: "profileId is required" });

/** Never repeats what was sent: it may be a secret in the wrong field. */
const envRef = checkedBy(validateEnvRef);
const noSecret = "Secret value must be non-empty";

/** An input of an uncertainty budget. */
const measured = z
  .strictObject(
    {
      name: requiredText("name of an input"),
      value: numeric("value of an input"),
      uncertainty: numeric("uncertainty of an input"),
      unit: optional(text("unit of an input")),
      type: oneOf("type of an input", ["A", "B"]).optional(),
      /** Null means infinitely many. */
      dof: optional(numeric("dof of an input")),
      distribution: oneOf("distribution of an input", UNCERTAINTY_DISTRIBUTIONS).optional(),
    },
    { error: notAnObject("Each input must be an object") },
  )
  // The worker would sample a distribution with 5 degrees of freedom instead, and not say so.
  .refine(input => input.distribution !== "student_t" || (input.dof ?? 0) > 2, {
    error: "The distribution student_t needs a dof above 2",
  });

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

/** A chat. An unknown one, also an empty one, has an answer of its own. */
const threadId = z.string({ error: "threadId is required" });
const triageBuckets = ["pinned", "active", "working", "settled", "archived"] as const satisfies ThreadTriageBucket[];
/** Where the window shows a chat. An unknown bucket counts as none. */
const triage = z.enum(triageBuckets).nullish().catch(undefined);
const notItemIds = "changed must be an array of item IDs";

/** Which sample project. Blank means the oscillator. */
const sampleKind = z.custom<SampleKind>().transform((value: unknown, ctx): SampleKind => {
  const kind = typeof value === "string" ? value.trim() || "oscillator" : undefined;
  const parsed = sampleKindSchema.safeParse(kind);
  if (parsed.success) return parsed.data;
  ctx.addIssue({
    code: "custom",
    message: kind === undefined ? "kind must be a string" : "Unsupported sample project kind: " + kind,
  });
  return z.NEVER;
});

/** Ends any subscription of the client, whatever its method: a stream that is not its own, or none, ends nothing. */
const unsubscribe = returns<{ unsubscribed: boolean }>()({
  params: z.object({
    /** Empty counts as left out. */
    streamId: optional(text("streamId")),
    /** The name of the same ID in the answer of `stream.subscribe`. Only used without a `streamId`. */
    subscriptionId: optional(text("subscriptionId")),
  }),
  errors: [],
});

/** The units of the axes of a plot. A client may send the whole axes. */
const axisPair = (name: string) => {
  const axis = (id: string) =>
    z.object({ unit: requiredTextOrNumber(`unit of ${name}.${id}`) }, { error: `${name}.${id} must be an object` });
  return z.object({ xAxis: axis("xAxis"), yAxis: axis("yAxis") }, { error: `${name} must be an object` });
};

const flag = (name: string) => optional(z.boolean({ error: `${name} must be a boolean` }));
const names = (name: string) =>
  optional(z.array(text(`An entry of ${name}`), { error: `${name} must be a list of strings` }));

/**
 * What a client means: an artifact of a result by `attemptId`, or a revision of a dataset by `datasetId`. A field without
 * a value names nothing. One that names both is refused: only a result has checks, and whichever half counted, the client
 * could mean the other one. The other fields, for example a label, stay as they came: the target of a calibration, the
 * provenance of an export and the report of a comparison keep the whole reference, and a repeated request must match it.
 */
const resourceRef = <T extends z.ZodRawShape>(name: string, fields: T) =>
  z
    .looseObject(
      {
        artifactId: optional(text("artifactId")),
        datasetId: optional(text("datasetId")),
        revision: optional(z.number({ error: "revision must be a number" })),
        digest: optional(text("digest")),
        ...fields,
      },
      { error: `${name} must be an object` },
    )
    .refine(ref => !(ref.attemptId && ref.datasetId), { error: "Name a result or a dataset, not both" });
const tableSource = resourceRef("source", {
  attemptId: optional(z.union([z.string(), z.number()], { error: "attemptId must be a string" })),
});

const filterOperators = ["=", "!=", ">", ">=", "<", "<=", "null", "present"] as const;
/** One condition for the rows of a table. */
const tableFilter = z
  .strictObject(
    {
      id: text("id of a filter"),
      op: z.enum(filterOperators, { error: `op of a filter must be one of: ${filterOperators.join(" ")}` }),
      /** Not used by "null" and "present". */
      value: optional(
        z.union([z.string(), z.number(), z.boolean()], {
          error: "value of a filter must be a string, a number or a boolean",
        }),
      ),
    },
    { error: notAnObject("Each filter must be an object") },
  )
  .refine(filter => ["null", "present"].includes(filter.op) || filter.value != null, {
    error: "value of a filter is required",
  });

/**
 * Which rows of a table, and what the window keeps with it: the window sends its whole view with every request, so each
 * method takes the fields of the others. All of them refuse a field that is not here: with a misspelled `filters` they
 * would answer for all rows.
 */
const tableView = {
  projectId,
  source: tableSource,
  search: optional(text("search")),
  /** Null is refused, here and in `sort`: the worker has never taken it. */
  filters: z.array(tableFilter, { error: "filters must be a list" }).optional(),
  /** One of the filters is enough. */
  any: flag("any"),
  sort: z
    .array(
      z.strictObject(
        { id: text("id of an entry of sort"), desc: flag("desc") },
        { error: notAnObject("Each entry of sort must be an object") },
      ),
      { error: "sort must be a list" },
    )
    .optional(),
  offset: numeric("offset").optional(),
  /** Columns. Empty means none. */
  x: optional(text("x")),
  y: optional(text("y")),
  sigma: optional(text("sigma")),
  low: optional(text("low")),
  high: optional(text("high")),
  /** All points in the order of the rows, not a selection by `x`. */
  original: flag("original"),
  model: optional(text("model")),
  /** False: a text may start a formula in a spreadsheet. Null is refused: it counted as false. */
  safe: z.boolean({ error: "safe must be a boolean" }).optional(),
  bom: flag("bom"),
  /** Names the operation for `data.operation.cancel`. The client picks a new one for each request. */
  operationKey: optional(text("operationKey")),
  // Only for the window: no method reads them.
  hidden: z.unknown().optional(),
  more: z.unknown().optional(),
  full: z.unknown().optional(),
  sep: z.unknown().optional(),
};
/** Empty means all columns. */
const tableColumnNames = names("columns");
const xRange = optional(
  z.tuple([numeric("An end of xRange"), numeric("An end of xRange")], { error: "xRange must be two numbers" }),
);
const rowNumber = z.number({ error: "An end of rowRange must be a number" });
/** `ys` are the lines. Empty means only `y`. */
const plotView = { ...tableView, x: requiredText("x"), y: requiredText("y"), ys: names("ys"), xRange };
const tableModels = ["linear", "quadratic", "power", "exponential"] as const;
const fitView = {
  ...tableView,
  x: requiredText("x"),
  y: requiredText("y"),
  model: z.enum(tableModels, { error: `model must be one of: ${tableModels.join(", ")}` }),
};
const readsTable = ["PROJECT_NOT_OPEN", "EXTERNAL_DATA_MISSING", "CORRUPT_STORE"] as const;

/**
 * How a file is read. A dataset keeps this as it is, and its `schemaDigest` stands for it. A field that is not here is
 * refused: the file would be read with the default.
 */
const tableOptions = z.strictObject(
  {
    /** "tsv" and "json", or anything else for CSV: the window sends the ending of the file. */
    format: text("format"),
    /** Empty means the one of the format. */
    separator: optional(text("separator")),
    encoding: z.enum(["utf8", "cp1251"], { error: "encoding must be utf8 or cp1251" }).optional(),
    /** Null is refused: it counted as false. */
    header: z.boolean({ error: "header must be a boolean" }).optional(),
    decimal: z.enum([".", ","], { error: "decimal must be a point or a comma" }).optional(),
    /** The texts that stand for no value. */
    missing: z.array(text("An entry of missing"), { error: "missing must be a list of strings" }).optional(),
  },
  { error: notAnObject("options must be an object") },
);
/** The columns of a new dataset. The message says which field of which column is wrong. */
const tableColumns = z.custom<DatasetColumn[]>().superRefine((value, ctx) => {
  for (const { message, path } of scientificTableSchema.shape.columns.safeParse(value).error?.issues ?? []) {
    ctx.addIssue({ code: "custom", message: `${["columns", ...path].join(".")}: ${message}` });
  }
});
/** The token of an import. An unknown one has an answer of its own. */
const uploadToken = text("token");

/** Refuses the fields that only another mode uses. Null counts as left out. */
function refuseFields<P extends object>(
  params: P,
  names: readonly (keyof P & string)[],
  mode: string,
  ctx: z.RefinementCtx,
) {
  const given = names.filter(name => params[name] != null);
  if (given.length) ctx.addIssue({ code: "custom", message: `Only the mode "${mode}" uses ${given.join(", ")}` });
}

/** What `science.units.check` takes for the oscillator. */
const oscillatorUnits = [
  "massKg",
  "stiffnessNm",
  "massUnit",
  "stiffnessUnit",
  "expectedUnit",
  "trajectoryUnit",
  "expectedLengthUnit",
] as const;

/** An operation on the tables of a project. The answer is always about the last one, also if another one is named. */
const operation = {
  projectId,
  id: optional(text("id")),
  /** The `operationKey` of the request, or the token of an import. */
  token: optional(text("token")),
};
/**
 * Stops the operation only if it is the one that is named: another window, or a calibration, may have started one since the
 * client looked. The answer is the state of the last operation, whether it was stopped or not.
 */
const cancelOperation = returns<DataOperation>()({
  params: z
    .strictObject(operation)
    .refine(({ id, token }) => id || token, { error: "Name the operation to cancel by its id or its token" }),
  errors: ["PROJECT_NOT_OPEN"],
});

/** The file that an export writes. The host knows only the local client well enough to let it name one. */
const outputFile = z
  .string({ error: "Local output required" })
  .refine(value => value.trim().length > 0, { error: "Local output required" });

/** One side of a comparison. The projects of the two sides may be different ones. */
const comparedRef = resourceRef("Each of refs", {
  projectId: requiredText("projectId of a ref"),
  attemptId: optional(text("attemptId")),
  inputRevision: optional(text("inputRevision")),
  schemaDigest: optional(text("schemaDigest")),
});
const TWO_REFS = "Select two resources";
/** The name of a column on each side. */
const columnPair = (name: string) =>
  z.tuple([text(name), text(name)], { error: `${name} must be the names of two columns` });
/** A number, or a text with one. The report says it as it was sent. */
const tolerance = (name: string) => asSent(numeric(name)).optional();
/**
 * How the rows of two tables belong together, or which series of a figure is compared with which columns of a table.
 * Refuses a field that is not here: the comparison would run with the default. The report and the snapshot keep it as it
 * is, and the digest of a snapshot command stands for it. Without it, or with null, no rows are compared.
 */
const comparisonQuery = optional(
  z.strictObject(
    {
      keys: z.array(columnPair("An entry of keys"), { error: "keys must be a list" }).optional(),
      time: optional(columnPair("time")),
      /** Without them, all columns with the same name on both sides. */
      columns: optional(z.array(columnPair("An entry of columns"), { error: "columns must be a list" })),
      /** Pairs that the user has made: from the number of a row on the left to one on the right. */
      manual: z
        .record(z.string(), z.number({ error: "An entry of manual must be a number" }), {
          error: issue => (issue.code === "invalid_type" ? "manual must be an object" : undefined),
        })
        .optional(),
      atol: tolerance("atol"),
      rtol: tolerance("rtol"),
      /** How far apart two times may be. */
      seconds: tolerance("seconds"),
      offsetSeconds: tolerance("offsetSeconds"),
      /** A row on the right may belong to more than one on the left. */
      reuse: flag("reuse"),
      /** Minutes from UTC, for times that do not say it. */
      zones: z
        .strictObject(
          { a: tolerance("a of zones"), b: tolerance("b of zones") },
          { error: notAnObject("zones must be an object") },
        )
        .optional(),
      // A figure and a table. The host fills in `keys` and `columns`.
      seriesId: optional(text("seriesId")),
      x: optional(text("x")),
      y: optional(text("y")),
      confirmAxes: flag("confirmAxes"),
    },
    { error: notAnObject("query must be an object") },
  ),
);
/** Unknown fields are dropped: the CLI sends the file of the user, which may be a whole report. */
const compareResources = returns<ResourceComparison>()({
  params: z.object({
    projectId,
    refs: z.tuple([comparedRef, comparedRef], { error: TWO_REFS }),
    query: comparisonQuery,
    /** Two quantities with no common `semanticId` mean the same. */
    confirmed: flag("confirmed"),
    /** Names the operation for `comparison.cancel` and `data.operation.get`. */
    operationKey: optional(text("operationKey")),
  }),
  errors: ["PROJECT_NOT_OPEN", "PROJECT_MISMATCH", "ARTIFACT_NOT_FOUND", "EXTERNAL_DATA_MISSING", "CORRUPT_STORE"],
});

const sideId = z.string().min(1).max(256);
const snapshotRefFields = {
  projectId: sideId,
  digest: sha256Schema,
  label: z.string().optional(),
  kind: sideId,
};
const snapshotRef = z.union(
  [
    z.object({ ...snapshotRefFields, attemptId: sideId, artifactId: sideId, inputRevision: sideId }),
    z.object({
      ...snapshotRefFields,
      datasetId: sideId,
      revision: z.number().int().positive(),
      schemaDigest: sha256Schema,
    }),
  ],
  { error: "Each of refs must name an artifact or a dataset revision in full" },
);
/** Drops the fields that it does not know, but not half of a reference that names two things. */
const snapshotSide = comparedRef.transform(ref => ref as z.input<typeof snapshotRef>).pipe(snapshotRef);
/** What a snapshot is made of. The journal keeps the digest of the parsed value, so a repeat after an update must get the same. */
export const comparisonSnapshotInput = z.strictObject({
  refs: z.tuple([snapshotSide, snapshotSide], { error: TWO_REFS }),
  confirmed: z.boolean({ error: "confirmed must be a boolean" }).default(false),
  query: comparisonQuery,
});
export type ComparisonSnapshotInput = z.infer<typeof comparisonSnapshotInput>;
const namesSnapshot = z.object({ projectId, snapshotId: sha256Schema });
/** The digest is a good one, but the project has no snapshot with it: ARTIFACT_NOT_FOUND, as for any other artifact. */
const readsSnapshot = ["PROJECT_NOT_OPEN", "ARTIFACT_NOT_FOUND", "CORRUPT_STORE"] as const;

/** A whole number, for example a revision. It is never converted: a repeated command must match the first one. */
const whole = (name: string, min = 0) => {
  const error = `${name} must be a whole number${min ? ` from ${min}` : ""}`;
  return z.number({ error }).int({ error }).min(min, { error });
};
/** Passes on what `schema` finds wrong in `value`. An unknown field keeps its code: its message is made from its name. */
const addIssues = (
  ctx: z.RefinementCtx,
  schema: z.ZodType,
  value: unknown,
  named = (text: string, _: string) => text,
) => {
  for (const issue of schema.safeParse(value).error?.issues ?? []) {
    const path = [...issue.path];
    if (issue.code === "unrecognized_keys") ctx.addIssue({ code: issue.code, keys: issue.keys, path });
    else ctx.addIssue({ code: "custom", message: named(issue.message, path.join(".")), path });
  }
};
/** The same as `asSent` for an object, and the message says which of its fields is wrong. */
const objectAsSent = <T extends z.ZodType>(name: string, schema: T) =>
  z
    .custom<z.input<T>>()
    .superRefine((value, ctx) =>
      addIssues(ctx, schema, value, (message, path) => `${name}${path && "."}${path}: ${message}`),
    );
/** The params of a method that takes several kinds of them: `pick` says which schema they must match. They stay as sent. */
const oneOfKinds = <S extends z.ZodRawShape>(shape: S, pick: (fields: Record<string, unknown>) => z.ZodType) =>
  z.looseObject(shape).superRefine((fields, ctx) => addIssues(ctx, pick(fields), fields));

const citationId = logicalId("citationId");
/** Left out, `library.search` answers with every record; with `limit` with a page of them, without the BibTeX. */
const searchLibrary = returns<CitationRevision[] | LibraryPage>()({
  params: z.strictObject({
    projectId,
    search: text("search").max(512, { error: "search must have at most 512 characters" }).optional(),
    offset: whole("offset").optional(),
    limit: whole("limit", 1).max(100, { error: "limit must be at most 100" }).optional(),
  }),
  errors: ["PROJECT_NOT_OPEN", "CORRUPT_STORE", "RECOVERY_REQUIRED"],
});
/** The codes of a command on the library or a manuscript: it is recorded with a digest of its params, see `REQUEST_ID_REUSED`. */
const changesPaper = [
  "PROJECT_NOT_OPEN",
  "REVIEW_CONFLICT",
  "REQUEST_ID_REUSED",
  "CORRUPT_STORE",
  "RECOVERY_REQUIRED",
] as const;
const readsPaper = ["PROJECT_NOT_OPEN", "CORRUPT_STORE", "RECOVERY_REQUIRED"] as const;
/** A new source, or a new revision of one. `expectedRevision` is the last one that the client knows, 0 for a new source. */
const saveCitation = returns<CitationRevision>()({
  params: z.strictObject({
    projectId,
    requestId,
    citationId,
    expectedRevision: whole("expectedRevision"),
    source: objectAsSent("source", sourceInput),
  }),
  errors: [...changesPaper],
});
/** A PDF of a source. A client may send the whole entry of `library.attachment.list`. */
const attachment = { projectId, attachmentId: text("attachmentId"), pdfDigest: text("pdfDigest") };

const manuscriptId = logicalId("manuscriptId");
const fragmentId = logicalId("fragmentId");
const documentMode = z.enum(["draft", "final"], { error: "mode must be draft or final" });
const place = whole("at");
/** The window also sends the revision that it shows, which a read does not need. */
const readsDocument = z.object({ projectId, manuscriptId });
/** The document as the client knows it. With another revision the host answers REVIEW_CONFLICT. */
const documentHead = {
  projectId,
  manuscriptId,
  expectedRevision: whole("expectedRevision"),
  baseDigest: text("baseDigest"),
};
/** The params of a change of a document. Nothing is dropped: it would silently be missing in the new revision. */
const changesDocument = <S extends z.ZodRawShape>(more: S) => z.strictObject({ ...documentHead, requestId, ...more });
const changedDocument = returns<ManuscriptRevision>();
const viewsDocument = returns<ManuscriptView>()({ params: readsDocument, errors: [...readsPaper, "REVIEW_CONFLICT"] });
const manuscriptDocument = objectAsSent("document", documentInput);
const manuscriptBinding = objectAsSent("binding", bindingInput);
const includesPdf = z.boolean({ error: "includePdf must be a boolean" }).optional();
/** Either `key` or `keys`: which results of the document a decision is for. */
const bindingKeys = {
  key: logicalId("key").optional(),
  keys: optional(
    z
      .array(logicalId("Each of keys"), { error: "keys must be a list" })
      .nonempty({ error: "keys must name at least one result" }),
  ),
};
const oneKeyOrKeys = ({ key, keys }: { key?: string | undefined; keys?: string[] | null | undefined }) =>
  (key === undefined) !== (keys == null);
const decidesDocument = <S extends z.ZodRawShape>(more: S) =>
  changesDocument({ ...bindingKeys, ...more }).refine(
    fields => oneKeyOrKeys(fields as { key?: string; keys?: string[] }),
    {
      error: "Name either key or keys",
    },
  );
/** The params of a change of a fragment. A new one has no revision yet, which may also be written as 0. */
const changesFragment = <S extends z.ZodRawShape>(more: S) =>
  z.strictObject({ projectId, requestId, fragmentId, expectedRevision: optional(whole("expectedRevision")), ...more });
const fragmentText = { template: filter("template"), label: filter("label") };
/** `manuscript.export` and its preview for fragments. */
const fragmentsExport = {
  projectId,
  mode: optional(documentMode),
  format: optional(z.enum(["markdown", "latex", "both"], { error: "format must be markdown, latex or both" })),
};
/**
 * A method that two generations of manuscripts have: with a `manuscriptId` the params are for that document, without one
 * for the older fragments. A `manuscriptId` that is null or empty is a mistake and does not mean the fragments.
 */
const forDocumentOr = (document: z.ZodType, fragment: z.ZodType) =>
  oneOfKinds({ projectId, requestId, manuscriptId: manuscriptId.optional() }, fields =>
    fields.manuscriptId === undefined ? fragment : document,
  );
const changedManuscript = returns<ManuscriptRevision | EpistemicNodeRecord>();
const ineligible = "CANDIDATE_INELIGIBLE";

/** A branch of the research: a dead end of a hypothesis, or a new hypothesis after a dead end. */
const recordsBranch = returns<{ title: string; reason: string; from: string; revision: number }>()({
  params: z.strictObject({
    projectId,
    requestId,
    /** The node that it starts at. */
    from: text("from"),
    nodeId: logicalId("nodeId"),
    title: text("title").min(1, { error: "title is required" }),
    reason: requiredText("reason"),
  }),
  errors: [...changesPaper],
});
const graphFilters = { kind: filter("kind"), bindingId: filter("bindingId") };
const epistemicNode = z.strictObject({ projectId, nodeId: text("nodeId"), ...graphFilters });

const zoteroOnly = "Trusted local connection required";
/**
 * What can fail in every request to a Zotero library, besides UNAUTHORIZED for a key that is missing, not valid or not
 * enough: Zotero wants a pause, or the Zotero of this computer is too old. SERVICE_ERROR is a Zotero that does not answer.
 */
const asksZotero = ["RESOURCE_LIMIT_EXCEEDED", "CAPABILITY_UNSUPPORTED"] as const;
const zoteroLibrary = { projectId, connection: zoteroConnection };
/** Of the first item of a page. */
const zoteroStart = whole("start").max(10_000_000, { error: "start must be at most 10 000 000" });
const zoteroPage = z.strictObject({
  ...zoteroLibrary,
  query: optional(text("query").max(256, { error: "query must have at most 256 characters" })),
  start: optional(zoteroStart),
});
/** What a client got from `zotero.sync.preview`. */
const zoteroPlan = { projectId, planId: z.uuid({ error: "planId must be the ID of a preview" }) };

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
  review: Decision | "pending" | null;
  receipt: Receipt | null;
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

/** The oscillator also answers with its state. */
export type SampleOpenResult = { projectId: string; root: string } & Partial<{
  sequence: number;
  summary: ProjectSummary;
  sampleMarker: true;
  /** The project had its runs already. */
  alreadyInitialized: boolean;
}>;

/** A source of the library at one revision. */
export type CitationRevision = CitationRecord & {
  citationId: string;
  revision: number;
  /** The places in the source that an author has read, for example "p. 5". */
  read: string[];
};

export type LibraryPage = {
  items: Omit<CitationRevision, "original" | "resolvedBibTeX">[];
  /** Of the first item. It is less than the one asked for if there are fewer sources now. */
  offset: number;
  total: number;
  /** All sources, also those that the search does not find. */
  librarySize: number;
};

/** How a source differs from its record in a registry. */
export type CitationCheck = {
  citationId: string;
  revision: number;
  provider: "Crossref" | "DataCite" | "arXiv";
  /** The DOI or the arXiv ID that was looked up. */
  id: string;
  comparisons: { field: string; local: string; remote: string; status: "missing" | "match" | "different" }[];
};

export type LibraryAttachment = {
  attachmentId: string;
  citationId: string;
  citationRevision: number;
  pdfDigest: string;
  size: number;
  mediaType: "application/pdf";
};

/** A note or a highlight that was imported from Zotero. */
export type LibraryMaterial = {
  attachmentId: string;
  citationId: string;
  citationRevision: number;
  kind: "note" | "annotation";
  /** The record in Zotero that it belongs to, its own key and its version there. */
  parent: string;
  key: string;
  version: number;
  context: string;
  change: { note: string } | { text: string; comment: string; page: string; position: string };
};

/** A manuscript at one revision, as the journal keeps it. */
export type ManuscriptRevision = ManuscriptDocument & {
  manuscriptId: string;
  revision: number;
  archived: boolean;
  bindings: ManuscriptBinding[];
  /** Updates of bindings that the author has not decided about. */
  proposals: ManuscriptBinding[];
  /** The digest of each cited source by its key. */
  sources: Record<string, string>;
  /** The numbers that need no result, by their place in the text. Older versions kept a text. */
  exceptions: Record<
    string,
    | string
    | {
        role: "constant" | "example" | "structural" | "citation";
        actor: string;
        revision: number;
        source?: { key: string; locator: string; at: number; digest: string };
      }
  >;
  /** The fragments that the document was made from. */
  importedFragments?: { fragmentId: string; revision: number; nodeId: string; key: string; seq: number }[];
};

/** The last revision, checked against the results and the sources of today. */
export type ManuscriptView = Omit<ManuscriptRevision, "bindings"> & {
  bindings: (ManuscriptBinding & { status: string })[];
  issues: ManuscriptIssue[];
  /** The text with the values in the place of the references. */
  rendered: string;
  resolved: {
    type: string;
    key: string;
    at: number;
    raw: string;
    locator?: string;
    value: string;
    signature: string;
  }[];
  /** The citations whose page an author has read. */
  verifiedLocators: { key: string; locator: string; at: number; digest: string }[];
  baseDigest: string;
  /** Nothing is open, so a final version can be exported. */
  allowed: boolean;
};

export type ManuscriptSummary = {
  manuscriptId: string;
  title: string;
  authors: string;
  revision: number;
  archived: boolean;
};

/** Text that is not a revision yet. `fp` is the digest of the command that saved it: the next one names it. */
export type ManuscriptDraft = { text: string; baseDigest: string; requestId: string; fp: string };

/** A sentence with one result, from before there were documents. */
export type ManuscriptFragment = {
  fragmentId: string;
  revision: number;
  attemptId: string;
  artifactId: string;
  bindingId: string;
  template: string;
  text: string;
  historical: boolean;
  artifactDigest: string;
  manifestDigest: string;
  label: string;
  proposal?: ManuscriptFragment;
  action: string;
};
type RecordedFragment = ManuscriptFragment & {
  actor: string | null;
  at: string | null;
  nodeId: string;
  seq: number;
  staleExplanation: StaleExplanation | null;
};
export type FragmentHead = RecordedFragment & { status: string };

export type FragmentsReport = {
  projectId: string;
  sequence: number;
  issues: { fragmentId: string; status: string }[];
  mode: "draft" | "final";
  format: "markdown" | "latex" | "both";
  allowed: boolean;
};

export type Publication = {
  publicationId: string;
  revision: 1;
  manuscriptId: string;
  documentRevision: number;
  baseDigest: string;
  mode: "draft" | "final";
  /** The digest of each file in the folder. */
  hashes: Record<string, string>;
};

/** A node of the research graph as the journal has it. */
export type EpistemicNode = EpistemicNodeRecord & {
  seq: number;
  actor: string | null;
  at: string | null;
  staleExplanation: StaleExplanation | null;
  freshness?: "current" | "stale" | "unknown";
};

export type TexStatus = {
  available: boolean;
  reason?: string;
  driver?: string;
  engineHash?: string;
  noticesHash?: string;
  bundleHash?: string;
  files?: number;
};

export type TexResult = {
  revision: number;
  kit: { engineHash: string; noticesHash?: string; bundleHash: string; files: number };
  /** Of the LaTeX source. */
  sourceDigest: string;
  digest: string;
  /** In Base64. */
  pdf: string;
};

/** A record of a Zotero library, as a list shows it. */
export type ZoteroRecord = {
  key: string;
  version: number;
  title: string;
  /** The Zotero that has answered. A client sends it back: another one may have another record under this key. */
  server: string;
  /** The source of this project that it is linked to. */
  citationId?: string;
};

export type ZoteroChangesPage = {
  /** All records that have changed since the last exchange. */
  count: number;
  offset: number;
  /** The sources whose records are no longer in Zotero. */
  unavailable: string[];
  items: ZoteroRecord[];
};

/** What `zotero.sync.apply` would do. A plan ends after five minutes. */
export type ZoteroPlan = {
  planId: string;
  server: string;
  /** Of the record in Zotero, if there is one. */
  version?: number;
  before: Record<string, unknown> | null;
  change: Record<string, unknown>;
  /** The next fields are only there for a source. Its version in Zotero at the last exchange. */
  baseVersion?: number | null;
  /** Fields that both sides have changed since then. */
  conflicts?: string[];
  retained?: string[];
  skipped?: string[];
};

/** What Zotero has saved, or the source, note or highlight that the project has now. */
export type ZoteroSyncResult =
  { key: string; version: number | string | null; reconciled?: true } | CitationRevision | LibraryMaterial;

/**
 * `details` of REVIEW_CONFLICT from `zotero.sync.receipt` if the record in Zotero has other contents than were sent. The
 * write can do nothing any more, so the host does not wait for it.
 */
export type ZoteroRecordChanged = { changedRecord: string };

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
  linkedManuscriptLab: boolean;
  sequence: number;
  activeRuns: boolean;
  activeTurns: boolean;
  pendingInboxCount: number;
  /** Whether the host trusts this project for unsandboxed hardened git inspection (#53). */
  trusted: boolean;
};

export type HostInfo = {
  hostId: string;
  pid: number;
  hostDir: string;
  ipcEndpoint: string;
  wsUrl: string;
  httpUrl: string;
  /** The file that the host was started from. A host of an older version does not say it. */
  daemonEntry?: string;
  projects: HostProjectListItem[];
  inboxCount: number;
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

export type SessionStartResult = {
  sessionId: string;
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
export type SessionListItem = SessionRecord & { live: boolean; activeTurnId: string | null };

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

/** "idle": there was no turn to stop. */
export type TurnCancelResult = { sessionId: string; status?: "idle"; turnId?: string; outcome?: TurnOutcome };

export type ApprovalDecideResult = {
  approvalId: string;
  sessionId: string;
  turnId: string;
  decision: ClientApprovalDecision;
  seq: number;
};

/** A table that a data method reads: a dataset revision, or a table artifact of a run. */
export type TableSource =
  | (DatasetDescriptor & { blocks?: undefined })
  | (Extract<TypedArtifactRef, { kind: "table" }> & {
      packaged: true;
      options: { format: string };
      datasetId?: undefined;
      revision?: undefined;
      schemaDigest?: undefined;
    });

/** The answer to `graph.compare.v2`. `graph.compare` has another one, `ComparisonReport`. */
export type ResourceComparison = {
  schema: "adept.comparison.v2";
  ownerProjectId: string;
  /** As the request named them. */
  refs: Record<string, unknown>[];
  /** The number of events in the project of each side. */
  sequence: number[];
  /** Null for a dataset. */
  statuses: (ComparisonAttemptSide | null)[];
  /** False: a check or an objection forbids the comparison. */
  allowed: boolean;
  /** Why there is no comparison. */
  reason?: string;
  quantity?: { unitsCompatible?: boolean; [key: string]: unknown };
  query?: unknown;
  seriesDigest?: string;
  axes?: unknown[];
  columns?: unknown[];
  /** The first rows that differ. `token` gets the others, until `comparison.release`. The CLI does not show it. */
  table?: { token?: string; counts: Record<string, number>; rows: Record<string, unknown>[] };
  evidence?: ({ binding: ManuscriptBinding; eligibility: string; educational: boolean } | null)[];
};
/** A report as a snapshot keeps it: the first 100 differences instead of the token. */
export type StoredComparison = Omit<ResourceComparison, "table" | "refs"> & {
  refs: ComparisonSnapshotInput["refs"];
  algorithm: string;
  direction: string;
  confirmed: boolean;
  table?: { counts: Record<string, number>; first100: Record<string, unknown>[] };
};
export type ComparisonSnapshot = { snapshotId: string; report: StoredComparison };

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

/** The end of an output stream, which the host keeps outside the journal. `totalBytes` counts all of it. */
export type StreamTail = { streamId: string; data: string; totalBytes: number };

/** A committed result with what it was computed from and what was said about it since. */
export type AttemptEvidence = {
  manifest: ResultManifest;
  /** The small text artifacts, by artifact ID: JSON is parsed. */
  artifactPayloads: Record<string, unknown>;
  /** Parsed if it is JSON, like `environment`. */
  input: unknown;
  source: string;
  environment: unknown;
  staleExplanation?: StaleExplanation;
  reproducibilityVerifications?: ReproducibilityVerification[];
  snapshot?: FrozenSnapshot;
  sandbox?: SandboxReport;
  terminal?: AttemptTerminalRecord;
  verifications?: VerificationCheck[];
  reviews?: AdversarialReview[];
  objections?: ReviewObjection[];
};

/** An artifact of a committed result. The attempt, the ID and the digest together find it again. */
export type ArtifactListItem = {
  projectId: string;
  attemptId: string;
  /** The digest of the inputs of the result. */
  inputRevision: string;
} & Pick<TypedArtifactRef, "artifactId" | "digest" | "label" | "kind">;

/** What depends on a node, as a tree: every step names its parent. */
export type GraphImpact = {
  /** The project as the request named it: its ID or its root directory. */
  projectId: string;
  sequence: number;
  nodeId: string;
  affected: {
    id: string;
    parent: string;
    depth: number;
    edgeId: string;
    kind: GraphEdge["kind"];
    /** The other ways that lead to the node. */
    additional?: { parent: string; edgeId: string; kind: GraphEdge["kind"] }[];
  }[];
};

/** The fields of the mode that was asked for. */
export type CasVerifyResult = { passed: boolean } & Partial<OscillatorCasResult & IdentityCasResult>;

/** `project.evidence` and `graph.evidence.get` are the same method. */
const evidence = returns<AttemptEvidence & { svg?: unknown; lineage: LineageChain }>()({
  params: z.object({ projectId, attemptId: requiredTextOrNumber("attemptId") }),
  normalize: fields => ({ ...fields, attemptId: fields.attemptId || fields.resultId }),
  errors: ["PROJECT_NOT_OPEN", "ATTEMPT_NOT_FOUND", "CORRUPT_STORE", "RECOVERY_REQUIRED"],
});

export const rpcMethods = {
  // A client of another version asks a host who it is and stops it with these three (`ensureHost` in
  // `apps/server/src/client.ts`). So they need nothing, refuse no field, and are open to every client.
  "host.ping": returns<{ pid: number; hostId: string; rss: number }>()({ params: z.object({}), errors: [] }),
  "host.info": returns<HostInfo>()({ params: z.object({}), errors: [] }),
  /** Stops the host after the answer, unless a project has active work. */
  "host.shutdown": returns<{ stopping: true }>()({ params: z.object({}), errors: ["ATTEMPT_ACTIVE"] }),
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
  /** Makes the sample if it is not there yet, which can take minutes. */
  "host.sample.open": returns<SampleOpenResult>()({
    params: z.object({
      kind: optional(sampleKind),
      /** The stream ID of the `host.sample.progress` events for this client. Not `optional()`: a null was always refused. */
      progressId: sampleProgressIdSchema.optional(),
      /** Runs the oscillator again. */
      rerun: optional(z.boolean({ error: "rerun must be a boolean" })),
    }),
    errors: [
      "PROJECT_NOT_OPEN",
      "PROJECT_LOCKED",
      "PROJECT_ID_CONFLICT",
      "PROJECT_TOO_NEW",
      "PROJECT_HAS_LINK",
      "ATTEMPT_ACTIVE",
      "ATTEMPT_UNCERTAIN",
      "CORRUPT_STORE",
      "RECOVERY_REQUIRED",
    ],
  }),
  "project.inspect": returns<ProjectSummary>()({
    params: z.object({ projectId }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  /** Runs the oscillator in a project that is marked as its sample. */
  "project.demo": returns<ProjectSummary>()({
    params: z.object({ projectId }),
    errors: [
      "PROJECT_NOT_OPEN",
      "ATTEMPT_ACTIVE",
      "ATTEMPT_UNCERTAIN",
      "REVIEW_CONFLICT",
      "CORRUPT_STORE",
      "RECOVERY_REQUIRED",
    ],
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
  /** The notebook trace that ships with the app. */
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
  /** The decision that a request made, null if there is none: the client asks after it got no answer. */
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
  "host.config.get": returns<HostConfig>()({ params: z.object({}), errors: [] }),
  /** Without a `patch` its fields may also come flat, beside each other; the types only offer `patch`. */
  "host.config.update": returns<HostConfig>()({
    params: z.object({
      /**
       * Its fields are not checked here. The host checks them together with the saved settings, and only after the question
       * who may change them: a WebSocket client that raises the ceiling or approves keys gets UNAUTHORIZED, whatever else
       * is wrong in the patch.
       */
      patch: z.custom<HostConfigPatch>(value => typeof value === "object" && value !== null && !Array.isArray(value), {
        error: "patch must be an object",
      }),
      /** The revision that the user saw: another one is a CONFIG_CONFLICT. Without one nothing is compared. */
      expectedRevision: optional(z.number({ error: "expectedRevision must be a number" })),
    }),
    normalize: fields => ({ ...fields, patch: fields.patch === undefined ? fields : fields.patch }),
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
  "harness.events.unsubscribe": unsubscribe,
  /** Starts an agent, which can take many seconds. */
  "harness.session.start": returns<SessionStartResult>()({
    params: z.strictObject({
      projectId,
      requestId,
      /** Empty: the host picks the ID. */
      sessionId: optional(text("sessionId")),
      profileId,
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
  /** A session runs one turn at a time: with another one this is ATTEMPT_ACTIVE. */
  "harness.turn.send": returns<TurnSendResult>()(turn),
  /** The turn starts after the running one and those that wait already. */
  "harness.turn.queue": returns<TurnQueueResult>()(turn),
  /** Stops the running turn first. If it does not end in time, the new one waits at the front of the queue. */
  "harness.turn.steer": returns<TurnQueueResult>()(turn),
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
  "harness.wire.unsubscribe": unsubscribe,
  /** Refuses unknown fields, as before the map. */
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
  "thread.list": returns<{ threads: ResearchThread[] }>()({
    params: z.object({
      projectId,
      includeArchived: optional(z.boolean({ error: "includeArchived must be a boolean" })),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "thread.history": returns<ResearchThread>()({
    params: z.object({ projectId, threadId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "thread.create": returns<ResearchThread>()({
    params: z.object({ projectId, title: optional(text("title")), triage }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "thread.update": returns<ResearchThread>()({
    params: z.object({
      projectId,
      threadId,
      /** Blank keeps the current one. */
      title: optional(text("title")),
      triage,
      /** Kept as they came. */
      items: optional(z.array(z.custom<ThreadMessageItem>(), { error: "items must be a list" })),
      /**
       * The IDs of the items that are new or different: only these are taken from `items`. Left out, as by older clients,
       * `items` replaces all. So null is refused: this client did not ask for that.
       */
      changed: z.array(z.string({ error: notItemIds }), { error: notItemIds }).optional(),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "thread.archive": returns<ResearchThread>()({
    params: z.object({ projectId, threadId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Without a bucket, and with "archived", the chat becomes active. */
  "thread.restore": returns<ResearchThread>()({
    params: z.object({ projectId, threadId, triage }),
    errors: ["PROJECT_NOT_OPEN"],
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
  /** At most 500 entries. The host refuses a path that leads out of the project, also through a link. */
  "workspace.files.list": returns<{ files: WorkspaceFileEntry[] }>()({
    params: z.object({
      projectId,
      /** Empty means the project folder. */
      dir: optional(text("dir")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "workspace.files.read": returns<WorkspaceFileContent>()({
    params: z.object({ projectId, path: requiredText("File path") }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "workspace.git.status": returns<WorkspaceGitStatus>()({
    params: z.object({ projectId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "workspace.diff.turn": returns<WorkspaceDiffResult>()({
    params: z.object({
      projectId,
      /** Empty means all files. */
      path: optional(text("path")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Starts the shell of the user. */
  "terminal.open": returns<TerminalSessionInfo>()({
    params: z.object({
      projectId,
      /** An existing folder inside the project, also through a link. A relative path counts from there; empty means it. */
      cwd: optional(text("cwd")),
      cols: optional(z.number({ error: "cols must be a number" })),
      rows: optional(z.number({ error: "rows must be a number" })),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "terminal.list": returns<{ terminals: TerminalSessionInfo[] }>()({
    params: z.object({ projectId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Called for every key. */
  "terminal.input": returns<{ accepted: boolean }>()({
    params: z.object({ projectId, terminalId, data: text("data") }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** The answer has the size that the terminal got: the host keeps it inside its limits. */
  "terminal.resize": returns<{ resized: boolean; cols: number; rows: number }>()({
    params: z.object({
      projectId,
      terminalId,
      cols: optional(numeric("cols")),
      rows: optional(numeric("rows")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "terminal.close": returns<{ closed: boolean }>()({
    params: z.object({ projectId, terminalId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** The size and the generation are only there for one terminal. */
  "terminal.subscribe": returns<
    { streamId: string } & Pick<TerminalReplay, "buffer" | "seq"> & Partial<TerminalReplay>
  >()({
    params: z.object({
      projectId,
      /** Empty means all terminals of the project, from now on. */
      terminalId: optional(text("terminalId")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "terminal.unsubscribe": unsubscribe,
  /** An unknown stream is empty. */
  "stream.read": returns<StreamTail>()({
    params: z.object({ projectId, streamId: outputStreamId, maxChars }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** The events have the `subscriptionId` as their stream ID: `streamId` is the output stream. */
  "stream.subscribe": returns<StreamTail & { subscriptionId: string }>()({
    params: z.object({ projectId, streamId: outputStreamId, maxChars }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "stream.unsubscribe": unsubscribe,
  "graph.artifacts.list": returns<{ items: ArtifactListItem[]; total: number }>()({
    params: z.object({ projectId, attemptId: filter("attemptId"), offset: optional(numeric("offset")) }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "graph.artifact.describe": returns<{ artifact: TypedArtifactRef; lineage: LineageChain }>()({
    params: z.object({ projectId, ...artifactKey }),
    errors: ["PROJECT_NOT_OPEN", "ARTIFACT_NOT_FOUND", "RECOVERY_REQUIRED"],
  }),
  "graph.artifact.lineage": returns<LineageChain>()({
    params: z.object({ projectId, ...artifactKey }),
    errors: ["PROJECT_NOT_OPEN", "ARTIFACT_NOT_FOUND", "RECOVERY_REQUIRED"],
  }),
  "graph.artifact.get": returns<ArtifactContent>()({
    params: z.object({
      projectId,
      attemptId: text("attemptId"),
      artifactId: text("artifactId"),
      /** `content` if left out. Which other parts there are depends on the kind of the artifact. */
      part: optional(text("part")),
      /** Null is refused: the client wanted a check and had nothing to compare with. */
      expectedDigest: text("expectedDigest").optional(),
      offset: optional(z.number({ error: "offset must be a number" })),
      length: optional(z.number({ error: "length must be a number" })),
      encoding: optional(z.enum(["base64", "utf8"], { error: "encoding must be base64 or utf8" })),
    }),
    errors: [
      "PROJECT_NOT_OPEN",
      "ATTEMPT_NOT_FOUND",
      "ARTIFACT_NOT_FOUND",
      "EXTERNAL_DATA_MISSING",
      "RESOURCE_LIMIT_EXCEEDED",
      "CORRUPT_STORE",
    ],
  }),
  "project.evidence": evidence,
  "graph.evidence.get": evidence,
  /** Refuses unknown fields, like `science.*`. */
  "graph.impact": returns<GraphImpact>()({
    params: z.strictObject({
      projectId,
      nodeId: requiredText("nodeId").max(1024, { error: "nodeId must have at most 1024 characters" }),
    }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  "graph.snapshot": returns<GraphSnapshot>()({
    params: z.object({ projectId }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  "graph.query": returns<{ nodes: GraphNode[] }>()({
    params: z.object({
      projectId,
      kind: filter("kind"),
      freshness: filter("freshness"),
      status: filter("status"),
      bindingId: filter("bindingId"),
    }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  "graph.node.get": returns<{ node: GraphNode; edges: GraphEdge[] }>()({
    params: z.object({ projectId, nodeId: requiredTextOrNumber("nodeId") }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  /** `nodeId` is a node, a binding, an attempt or a digest. Each may also come under its own name. */
  "graph.lineage.get": returns<LineageChain>()({
    params: z.object({ projectId, nodeId: requiredTextOrNumber("nodeId") }),
    normalize: fields => ({
      ...fields,
      nodeId: fields.nodeId || fields.bindingId || fields.digest || fields.attemptId,
    }),
    errors: ["PROJECT_NOT_OPEN", "ATTEMPT_NOT_FOUND", "RECOVERY_REQUIRED"],
  }),
  "graph.compare": returns<ComparisonReport>()({
    params: z.object({
      projectId,
      leftId: requiredTextOrNumber("leftId"),
      rightId: requiredTextOrNumber("rightId"),
    }),
    errors: ["PROJECT_NOT_OPEN", "ATTEMPT_NOT_FOUND", "RECOVERY_REQUIRED"],
  }),
  // The calculations refuse unknown fields: with a misspelled `massKG` they would run with the default mass. A field of
  // the other mode is refused too, as in the tools of the agents: the answer would be about something that nobody asked.
  "science.env": returns<ScienceEnvironment>()({ params: z.strictObject({}), errors: [] }),
  /** With the mode "oscillator" the period of an oscillator, otherwise whether `lhs` equals `rhs`. */
  "science.cas.verify": returns<CasVerifyResult>()({
    params: z
      .strictObject({
        mode: optional(text("mode")),
        massKg: positive("massKg").optional(),
        stiffnessNm: positive("stiffnessNm").optional(),
        displacementM: numeric("displacementM").optional(),
        velocityMs: numeric("velocityMs").optional(),
        lhs: textOrNumber("lhs").optional(),
        rhs: textOrNumber("rhs").optional(),
        symbols: optional(z.array(text("symbol"), { error: "symbols must be a list of strings" })),
        assumptions: optional(
          z.record(
            z.string(),
            z.enum(SYMBOL_ASSUMPTIONS, { error: `An assumption must be one of: ${SYMBOL_ASSUMPTIONS.join(", ")}` }),
            { error: "assumptions must be an object" },
          ),
        ),
      })
      .superRefine((p, ctx) =>
        p.mode === "oscillator"
          ? refuseFields(p, ["lhs", "rhs", "symbols", "assumptions"], "identity", ctx)
          : refuseFields(p, ["massKg", "stiffnessNm", "displacementM", "velocityMs"], "oscillator", ctx),
      )
      // A side that is missing, for example misspelled, must not count as 0: `{}` would be a proof.
      .refine(p => p.mode === "oscillator" || p.lhs?.trim(), { error: "lhs is required" })
      .refine(p => p.mode === "oscillator" || p.rhs?.trim(), { error: "rhs is required" }),
    errors: [],
  }),
  "science.units.check": returns<UnitsCheckResult>()({
    params: z
      .strictObject({
        /** The oscillator if it is left out. Another mode is refused: the worker would check the oscillator instead. */
        mode: optional(z.enum(["oscillator", "convert"], { error: "mode must be oscillator or convert" })),
        value: numeric("value").optional(),
        fromUnit: text("fromUnit").optional(),
        toUnit: text("toUnit").optional(),
        massKg: positive("massKg").optional(),
        stiffnessNm: positive("stiffnessNm").optional(),
        massUnit: text("massUnit").optional(),
        stiffnessUnit: text("stiffnessUnit").optional(),
        expectedUnit: text("expectedUnit").optional(),
        trajectoryUnit: text("trajectoryUnit").optional(),
        expectedLengthUnit: text("expectedLengthUnit").optional(),
      })
      .superRefine((p, ctx) =>
        p.mode === "convert"
          ? refuseFields(p, oscillatorUnits, "oscillator", ctx)
          : refuseFields(p, ["value", "fromUnit", "toUnit"], "convert", ctx),
      )
      .refine(
        p => p.mode !== "convert" || (p.value !== undefined && p.fromUnit !== undefined && p.toUnit !== undefined),
        { error: "value, fromUnit and toUnit are required" },
      ),
    errors: [],
  }),
  /** The handler asks for the `requestId`, which the other methods may leave out. */
  "science.oscillator.editStiffness": returns<{ target: string }>()({
    params: z.strictObject({ projectId, requestId, expectedTarget: sha256Schema, stiffnessNm: z.number().positive() }),
    invalid: "Positive stiffness, target digest and request ID required",
    errors: ["PROJECT_NOT_OPEN", "REVIEW_CONFLICT", "REQUEST_ID_REUSED", "CORRUPT_STORE", "RECOVERY_REQUIRED"],
  }),
  /**
   * An attempt that has a result already is not run again: its result comes back, whatever the numbers are. So it is the run
   * that refuses a mass, a stiffness or a tolerance that is not above 0, and not the schema.
   */
  "science.oscillator.run": returns<AttemptEvidence>()({
    params: z.strictObject({
      projectId,
      attemptId: requiredTextOrNumber("attemptId"),
      /** Empty means the default binding. */
      bindingId: optional(textOrNumber("bindingId")),
      massKg: numeric("massKg").optional(),
      stiffnessNm: numeric("stiffnessNm").optional(),
      displacementM: numeric("displacementM").optional(),
      velocityMs: numeric("velocityMs").optional(),
      toleranceM: numeric("toleranceM").optional(),
      seedUnitError: optional(z.boolean({ error: "seedUnitError must be a boolean" })),
      /** False: the run does not make its inputs the target of the binding. */
      updateTarget: optional(z.boolean({ error: "updateTarget must be a boolean" })),
    }),
    errors: [
      "PROJECT_NOT_OPEN",
      "ATTEMPT_UNCERTAIN",
      "ATTEMPT_ACTIVE",
      "REQUEST_ID_REUSED",
      "CORRUPT_STORE",
      "RECOVERY_REQUIRED",
    ],
  }),
  /** Unknown fields of the `check` are no mistake: the journal keeps them. */
  "science.verify.record": returns<EventRecord>()({
    params: z.strictObject({ projectId, requestId, check: asSent(verificationCheckSchema) }),
    invalid: "Invalid VerificationCheck payload",
    errors: ["PROJECT_NOT_OPEN", "ATTEMPT_NOT_FOUND", "REQUEST_ID_REUSED", "RECOVERY_REQUIRED"],
  }),
  "science.metrology.propagate": returns<UncertaintyReport>()({
    params: z.strictObject({
      formula: requiredText("formula"),
      inputs: z
        .array(measured, { error: "inputs must be a list" })
        .min(1, { error: "inputs must have at least one entry" }),
      correlations: optional(
        z.array(
          z.strictObject(
            {
              left: text("left of a correlation"),
              right: text("right of a correlation"),
              r: numeric("r of a correlation"),
            },
            { error: notAnObject("Each correlation must be an object") },
          ),
          { error: "correlations must be a list" },
        ),
      ),
      correlationMatrix: optional(
        z.array(
          z.array(numeric("An entry of correlationMatrix"), { error: "correlationMatrix must be a list of lists" }),
          {
            error: "correlationMatrix must be a list of lists",
          },
        ),
      ),
      outputUnit: optional(text("outputUnit")),
      coverageProbability: numeric("coverageProbability").optional(),
      /** The limits of the worker, which would silently take the nearest one. */
      monteCarloSamples: numeric("monteCarloSamples")
        .pipe(
          z
            .number()
            .int({ error: "monteCarloSamples must be a whole number" })
            .min(500, { error: "monteCarloSamples must be between 500 and 200000" })
            .max(200_000, { error: "monteCarloSamples must be between 500 and 200000" }),
        )
        .optional(),
      seed: numeric("seed")
        .pipe(z.number().int({ error: "seed must be a whole number" }))
        .optional(),
    }),
    errors: [],
  }),
  "science.metrology.fit": returns<CalibrationFitResult>()({
    params: z.strictObject({
      x: z.array(numeric("An entry of x"), { error: "x must be a list of numbers" }),
      y: z.array(numeric("An entry of y"), { error: "y must be a list of numbers" }),
      sigmaY: optional(z.array(numeric("An entry of sigmaY"), { error: "sigmaY must be a list of numbers" })),
      model: oneOf("model", CALIBRATION_MODELS).optional(),
    }),
    errors: [],
  }),
  "science.metrology.auditUnits": returns<UnitAuditResult>()({
    params: z.strictObject({ source: text("source") }),
    errors: [],
  }),
  "project.rerunVerify": returns<ReproducibilityVerification>()({
    params: z.object({ projectId, requestId, attemptId: requiredTextOrNumber("attemptId") }),
    errors: [
      "PROJECT_NOT_OPEN",
      "ATTEMPT_NOT_FOUND",
      "REPRODUCIBILITY_FAILED",
      "REQUEST_ID_REUSED",
      "EXTERNAL_DATA_MISSING",
      "CORRUPT_STORE",
      "RECOVERY_REQUIRED",
    ],
  }),
  "dataset.list": returns<DatasetDescriptor[]>()({ params: z.object({ projectId }), errors: ["PROJECT_NOT_OPEN"] }),
  /** The revisions of a dataset; an unknown one has none. */
  "dataset.history": returns<DatasetDescriptor[]>()({
    params: z.object({ projectId, datasetId: text("datasetId") }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "dataset.get": returns<TableSource>()({
    params: z.object({ projectId, source: tableSource }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "table.describe": returns<TableSource>()({
    params: z.object({ projectId, source: tableSource }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "dataset.verify": returns<{ ok: true }>()({
    params: z.object({ projectId, source: tableSource }),
    errors: [...readsTable],
  }),
  /** Says where the file of a dataset is now that is not in the project. */
  "dataset.relink": returns<true>()({
    localOnly: "Cannot relink: local only",
    params: z.object({ projectId, source: tableSource, file: requiredText("file") }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "dataset.import.begin": returns<{ token: string }>()({
    params: z.object({
      projectId,
      /** A file of this computer, which only a local client may name. Empty: the client sends the file in parts. */
      file: optional(text("file")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "dataset.import.append": returns<true>()({
    params: z.object({
      projectId,
      token: uploadToken,
      /** How much the host has already. */
      offset: z.number({ error: "offset must be a number" }),
      /** Base64 with its padding, and without line breaks. */
      data: text("data"),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "dataset.import.preview": returns<{ columns: DatasetColumn[]; rows: unknown[][] }>()({
    params: z.object({ projectId, token: uploadToken, options: tableOptions }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Refuses unknown fields: the journal would keep the default for good, for example a copy instead of a link. */
  "dataset.import.commit": returns<DatasetDescriptor>()({
    params: z.strictObject({
      projectId,
      requestId,
      token: uploadToken,
      options: tableOptions,
      columns: tableColumns,
      /** False: the project keeps no copy of the file, which must be on this computer. */
      packaged: flag("packaged"),
      /** Empty: a new dataset. Otherwise a new revision, and `expectedRevision` is the last one that the client knows. */
      datasetId: optional(text("datasetId")),
      expectedRevision: optional(z.number({ error: "expectedRevision must be a number" })),
      label: optional(text("label")),
      origin: optional(text("origin")),
      author: optional(text("author")),
      method: optional(text("method")),
      license: optional(text("license")),
    }),
    errors: [...readsTable, "REQUEST_ID_REUSED", "RECOVERY_REQUIRED"],
  }),
  "dataset.import.cancel": returns<true>()({
    params: z.object({ projectId, token: uploadToken }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Which page: from `offset`, or the one that starts with the row `rowId`. */
  "table.query": returns<TablePage>()({
    params: z.strictObject({
      ...tableView,
      columns: tableColumnNames,
      /** 0 and null mean none: the window sends null for a text that is no number. */
      rowId: optional(numeric("rowId")),
    }),
    errors: [...readsTable],
  }),
  "table.statistics": returns<TableStatistics>()({
    params: z.strictObject({ ...tableView, columns: tableColumnNames }),
    errors: [...readsTable],
  }),
  /** A selection of the points if there are many. */
  "plot.query": returns<PlotQueryResult>()({ params: z.strictObject(plotView), errors: [...readsTable] }),
  /** The row next to `at`, as in `plot.query`. With `original` and `nearY` next to both, measured in spans. */
  "plot.nearest": returns<TablePage["rows"][number] | null>()({
    params: z.strictObject({
      ...plotView,
      at: numeric("at"),
      /** The line that is meant. Empty means `y`. */
      pickY: optional(text("pickY")),
      nearY: optional(numeric("nearY")),
      spanX: optional(numeric("spanX")),
      spanY: optional(numeric("spanY")),
    }),
    errors: [...readsTable],
  }),
  /** The units of the axes of two plots: how to get from `right` to `left`, for x and y. Null if they do not fit. */
  "plot.convertAxes": returns<{ offset: number; scale: number }[] | null>()({
    params: z.object({ left: axisPair("left"), right: axisPair("right") }),
    errors: [],
  }),
  /** How many rows a calibration would use. */
  "calibration.preview": returns<{ total: number; valid: number; excluded: number }>()({
    params: z.strictObject(fitView),
    errors: [...readsTable],
  }),
  /** A repeat with the same `requestId` gets the first answer. The answer to a rerun is its record. */
  "science.calibration.run": returns<{ attemptId: string; report: CalibrationReport } | ReproducibilityVerification>()({
    params: z.strictObject({
      ...fitView,
      requestId,
      /** Empty: the host names it after the request. */
      attemptId: optional(text("attemptId")),
      /** Fits block by block, as it does for a large table. */
      block: flag("block"),
      /** An attempt to calculate again. The other fields must be exactly its recorded inputs. */
      rerun: optional(text("rerun")),
    }),
    errors: [...readsTable, "REQUEST_ID_REUSED", "ATTEMPT_UNCERTAIN", "RECOVERY_REQUIRED"],
  }),
  /** Writes the selected rows and a file with their provenance, which has the query as it was sent. */
  "data.export": returns<{ rows: number } | { digest: string }>()({
    localOnly: "Local output required",
    params: z.strictObject({
      ...tableView,
      dest: outputFile,
      columns: tableColumnNames,
      separator: text("separator").optional(),
      xRange,
      /** The first and the last row of the selection. */
      rowRange: optional(z.tuple([rowNumber, rowNumber], { error: "rowRange must be two numbers" })),
      /** The file of the dataset as it is, whatever the other fields say. */
      rawBytes: flag("rawBytes"),
    }),
    errors: [...readsTable],
  }),
  "data.operation.get": returns<DataOperation>()({ params: z.object(operation), errors: ["PROJECT_NOT_OPEN"] }),
  "data.operation.cancel": cancelOperation,
  "graph.compare.v2": compareResources,
  "comparison.prepare": compareResources,
  "comparison.resolve": compareResources,
  "comparison.cancel": cancelOperation,
  /** The next 100 differences. */
  "comparison.page": returns<Record<string, unknown>[]>()({
    params: z.object({
      projectId,
      token: text("token"),
      offset: optional(z.number({ error: "Invalid page" }).int("Invalid page").min(0, "Invalid page")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Writes all differences to a new file. */
  "comparison.export": returns<true>()({
    localOnly: "Local output required",
    params: z.object({ projectId, token: text("token"), dest: outputFile, safe: flag("safe") }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Gives the table of a comparison back; also true if there is none. */
  "comparison.release": returns<true>()({
    params: z.object({ projectId, token: text("token") }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /**
   * Needs a `requestId`. A repeat gets the first answer, also if a project of a side is not open anymore. REVIEW_CONFLICT: a
   * project of a side has changed during the comparison.
   */
  "comparison.snapshot.create": returns<ComparisonSnapshot>()({
    params: comparisonSnapshotInput.extend({ projectId, requestId }),
    errors: [...compareResources.errors, "REQUEST_ID_REUSED", "REVIEW_CONFLICT", "RECOVERY_REQUIRED"],
  }),
  "comparison.snapshot.list": returns<{ snapshotId: string; sequence: number; label: string }[]>()({
    params: z.object({ projectId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "comparison.snapshot.get": returns<ComparisonSnapshot>()({ params: namesSnapshot, errors: [...readsSnapshot] }),
  "comparison.snapshot.verify": returns<{ snapshotId: string; integrity: "verified" }>()({
    params: namesSnapshot,
    errors: [...readsSnapshot],
  }),
  /** Whether each side is still what the snapshot has, and `ref` to compare it again. */
  "comparison.snapshot.sources": returns<{ sides: { state: string; ref?: Record<string, unknown> }[] }>()({
    params: namesSnapshot,
    errors: [...readsSnapshot],
  }),
  "library.search": searchLibrary,
  "citation.list": searchLibrary,
  "citation.get": returns<CitationRevision>()({
    params: z.object({ projectId, citationId }),
    errors: [...readsPaper],
  }),
  /** The revisions of a source; an unknown one has none. */
  "citation.history": returns<CitationRevision[]>()({
    params: z.object({ projectId, citationId }),
    errors: [...readsPaper],
  }),
  "citation.create": saveCitation,
  "citation.import.apply": saveCitation,
  "citation.update": saveCitation,
  /** The author has read the source at this place. Refuses other fields of the source: they would not be saved. */
  "citation.confirmReading": returns<CitationRevision>()({
    params: z.strictObject({
      projectId,
      requestId,
      citationId,
      expectedRevision: whole("expectedRevision"),
      locator: requiredText("locator"),
    }),
    errors: [...changesPaper],
  }),
  /** All sources. There is no selection, so a field that would be one is refused. */
  "citation.exportBibTeX": returns<string>()({ params: z.strictObject({ projectId }), errors: [...readsPaper] }),
  /** The records of a BibTeX file, for `citation.import.apply`. */
  "citation.import.preview": returns<CitationRecord[]>()({
    params: z.strictObject({
      projectId,
      text: text("text").max(4_000_000, { error: "text must have at most 4 000 000 characters" }),
    }),
    errors: ["PROJECT_NOT_OPEN", "RECOVERY_REQUIRED"],
  }),
  /** Asks a registry for the record with the DOI or the arXiv ID of the source. Nothing else leaves the host. */
  "citation.verify": returns<CitationCheck>()({
    params: z.strictObject({
      projectId,
      citationId,
      expectedRevision: whole("expectedRevision", 1),
      provider: z.enum(["Crossref", "DataCite", "arXiv"], { error: "provider must be Crossref, DataCite or arXiv" }),
    }),
    errors: [...readsPaper],
  }),
  /** Copies a PDF of this computer into the project. Needs a `requestId`. */
  "library.attachment.import": returns<LibraryAttachment>()({
    localOnly: "Local PDF import requires a local connection",
    params: z.strictObject({
      projectId,
      requestId,
      citationId,
      expectedRevision: whole("expectedRevision", 1),
      file: requiredText("file"),
    }),
    errors: [...changesPaper, "RESOURCE_LIMIT_EXCEEDED"],
  }),
  /** The PDF files of a source; an unknown one has none. */
  "library.attachment.list": returns<LibraryAttachment[]>()({
    params: z.object({ projectId, citationId: text("citationId") }),
    errors: [...readsPaper],
  }),
  /** The next five notes and highlights of a source from `start`. `next` is null at the end. */
  "library.attachment.materials": returns<{ items: LibraryMaterial[]; next: number | null }>()({
    params: z.object({ projectId, citationId: text("citationId"), start: optional(whole("start")) }),
    errors: [...readsPaper],
  }),
  /** The next MiB of a PDF from `offset`, in Base64. */
  "library.attachment.open": returns<{ offset: number; total: number; next: number; bytes: string }>()({
    params: z.object({ ...attachment, offset: optional(whole("offset")) }),
    errors: [...readsPaper],
  }),
  "library.attachment.verify": returns<LibraryAttachment & { verified: true }>()({
    params: z.object(attachment),
    errors: [...readsPaper],
  }),
  /** Whether Zotero runs on this computer and lets other programs in. */
  "zotero.status": returns<{ server: string | null; version: string | null; available: boolean }>()({
    localOnly: zoteroOnly,
    params: z.object({}),
    errors: ["RESOURCE_LIMIT_EXCEEDED"],
  }),
  /** Keeps a key of the Zotero web service in the keychain, after a request with it. No message repeats the params. */
  "zotero.connect": returns<{ userID?: unknown; access?: unknown }>()({
    localOnly: zoteroOnly,
    params: z.object({
      key: z
        .string({ error: "key is required" })
        .regex(/^[A-Za-z0-9]{16,128}$/, { error: "A Zotero key has 16 to 128 letters and digits" }),
    }),
    errors: ["RESOURCE_LIMIT_EXCEEDED", "KEYCHAIN_UNAVAILABLE"],
  }),
  "zotero.search": returns<ZoteroRecord[]>()({
    localOnly: zoteroOnly,
    params: zoteroPage,
    errors: ["PROJECT_NOT_OPEN", ...asksZotero],
  }),
  "zotero.collections": returns<Pick<ZoteroRecord, "key" | "version" | "title">[]>()({
    localOnly: zoteroOnly,
    params: zoteroPage,
    errors: ["PROJECT_NOT_OPEN", ...asksZotero],
  }),
  /** Asks for the changes since the last time, with `rescan` for all records, and answers with a page of those to review. */
  "zotero.changes": returns<ZoteroChangesPage>()({
    localOnly: zoteroOnly,
    params: z.strictObject({
      ...zoteroLibrary,
      start: whole("start").optional(),
      rescan: z.boolean({ error: "rescan must be a boolean" }).optional(),
    }),
    errors: ["PROJECT_NOT_OPEN", "REVIEW_CONFLICT", ...asksZotero],
  }),
  /** The notes or the highlights of a record. `next` is the start of the next page. */
  "zotero.material.list": returns<{
    items: { key: string; version: number; summary: string }[];
    next: number | null;
    server: string;
  }>()({
    localOnly: zoteroOnly,
    params: z.strictObject({
      ...zoteroLibrary,
      kind: z.enum(["note", "annotation"], { error: "kind must be note or annotation" }),
      parent: zoteroKey("parent"),
      start: optional(whole("start").max(1_000_000, { error: "start must be at most 1 000 000" })),
    }),
    errors: ["PROJECT_NOT_OPEN", ...asksZotero],
  }),
  /** The PDF files of a record that Zotero itself keeps. */
  "zotero.pdf.list": returns<Omit<ZoteroRecord, "citationId">[]>()({
    localOnly: zoteroOnly,
    params: z.strictObject({ ...zoteroLibrary, parent: zoteroKey("parent") }),
    errors: ["PROJECT_NOT_OPEN", ...asksZotero],
  }),
  /** Copies a PDF of `zotero.pdf.list` into the project. Needs a `requestId`. */
  "zotero.pdf.import": returns<LibraryAttachment>()({
    localOnly: zoteroOnly,
    params: z.strictObject({
      ...zoteroLibrary,
      requestId,
      parent: zoteroKey("parent"),
      key: zoteroKey("key"),
      server: text("server"),
      version: whole("version"),
      citationId,
      expectedRevision: whole("expectedRevision", 1),
    }),
    errors: [...changesPaper, ...asksZotero],
  }),
  /** Compares a source, a note, a highlight or a collection with Zotero. Changes nothing. */
  "zotero.sync.preview": returns<ZoteroPlan>()({
    localOnly: zoteroOnly,
    params: oneOfKinds({ projectId }, ({ kind, parent }) =>
      (kind === "collection"
        ? collectionPreview
        : kind !== undefined || parent !== undefined
          ? materialPreview
          : citationPreview
      ).extend({ projectId }),
    ),
    errors: [...readsPaper, "REVIEW_CONFLICT", "ATTEMPT_ACTIVE", "ATTEMPT_UNCERTAIN", ...asksZotero],
  }),
  /**
   * Does what the preview has shown. Needs a `requestId`; the same one again gets the first answer. INVALID_REQUEST,
   * REVIEW_CONFLICT, UNAUTHORIZED, RESOURCE_LIMIT_EXCEEDED and ATTEMPT_ACTIVE say that nothing was written, and so does
   * TRANSPORT_ERROR with `ZoteroUnreachable`. After any other failure it may have been, so `zotero.sync.receipt` has to tell:
   * for the plan in the details of ATTEMPT_UNCERTAIN, which can be an earlier one that this plan has to wait for.
   */
  "zotero.sync.apply": returns<ZoteroSyncResult>()({
    localOnly: zoteroOnly,
    params: z.strictObject({
      ...zoteroPlan,
      requestId,
      /** Overwrites fields that both sides have changed. */
      resolveConflicts: flag("resolveConflicts"),
    }),
    errors: [...changesPaper, "ATTEMPT_ACTIVE", "ATTEMPT_UNCERTAIN", "KEYCHAIN_UNAVAILABLE", ...asksZotero],
  }),
  /** Gives up a plan. Needs a `requestId`. */
  "zotero.sync.cancel": returns<true>()({
    localOnly: zoteroOnly,
    params: z.strictObject({ ...zoteroPlan, requestId }),
    errors: ["PROJECT_NOT_OPEN", "REVIEW_CONFLICT"],
  }),
  /**
   * The outcome of a plan that was applied with the request ID `zotero-` and its ID, also if the answer was lost. Null if
   * there is none. `written: false` says that the write is not in Zotero. The host does not wait for it any more then, and
   * the change can be sent again with a new plan. After REVIEW_CONFLICT with `ZoteroRecordChanged` the host does not wait
   * either: the record has other contents, so the user has to look at it before a new plan.
   */
  "zotero.sync.receipt": returns<ZoteroSyncResult | { key: string; written: false } | null>()({
    localOnly: zoteroOnly,
    params: z.strictObject(zoteroPlan),
    errors: [...readsPaper, "REVIEW_CONFLICT", "REQUEST_ID_REUSED", ...asksZotero],
  }),
  "publication.list": returns<Publication[]>()({ params: z.object({ projectId }), errors: [...readsPaper] }),
  "publication.get": returns<Publication>()({
    params: z.object({ projectId, publicationId: text("publicationId") }),
    errors: [...readsPaper],
  }),
  "graph.deadEnd.record": recordsBranch,
  "graph.branch.create": recordsBranch,
  /** The nodes of the research graph. A misspelled filter would not count, so it is refused. */
  "graph.epistemic.list": returns<EpistemicNode[]>()({
    params: z.strictObject({ projectId, ...graphFilters, freshness: filter("freshness") }),
    errors: [...readsPaper],
  }),
  /** The last revision of a node, or with the ID of a revision that one. */
  "graph.epistemic.get": returns<EpistemicNode>()({ params: epistemicNode, errors: [...readsPaper] }),
  "graph.epistemic.history": returns<EpistemicNode[]>()({ params: epistemicNode, errors: [...readsPaper] }),
  "graph.epistemic.record": returns<EpistemicNodeRecord>()({
    params: z.strictObject({
      projectId,
      requestId,
      nodeId: logicalId("nodeId"),
      kind: z.enum(epistemicNodeRecordSchema.shape.kind.options, { error: "kind must be a kind of node" }),
      label: requiredText("label").refine(value => value.trim().length <= 512, {
        error: "label must have at most 512 characters",
      }),
      /** Left out or 0 for a new node. */
      expectedRevision: optional(whole("expectedRevision")),
      data: optional(z.record(z.string(), z.unknown(), { error: "data must be an object" })),
      edges: optional(
        z.array(
          z.strictObject(
            {
              targetId: text("targetId of an edge"),
              kind: z.enum(["dependsOn", "cites", "derivedFrom", "supports", "contradicts"], {
                error: "kind of an edge must be dependsOn, cites, derivedFrom, supports or contradicts",
              }),
            },
            { error: notAnObject("Each edge must be an object") },
          ),
          { error: "edges must be a list" },
        ),
      ),
    }),
    errors: [...changesPaper],
  }),
  "manuscript.document.list": returns<ManuscriptSummary[]>()({
    params: z.object({ projectId }),
    errors: [...readsPaper],
  }),
  /** The document as it is now. The three other methods with this answer have other names for the same question. */
  "manuscript.document.get": viewsDocument,
  "manuscript.validate": viewsDocument,
  "manuscript.impact": viewsDocument,
  "manuscript.binding.list": viewsDocument,
  "manuscript.document.create": changedDocument({
    params: z.strictObject({
      projectId,
      requestId,
      manuscriptId,
      expectedRevision: whole("expectedRevision"),
      document: manuscriptDocument,
    }),
    errors: [...changesPaper],
  }),
  "manuscript.document.update": changedDocument({
    params: changesDocument({ document: manuscriptDocument }),
    errors: [...changesPaper],
  }),
  "manuscript.document.archive": changedDocument({ params: changesDocument({}), errors: [...changesPaper] }),
  "manuscript.document.restore": changedDocument({ params: changesDocument({}), errors: [...changesPaper] }),
  /** Copies the last revision to the new document `newId`. */
  "manuscript.document.duplicate": changedDocument({
    params: changesDocument({
      newId: logicalId("newId"),
      title: requiredText("title").refine(value => value.trim().length <= 300, {
        error: "title must have at most 300 characters",
      }),
    }),
    errors: [...changesPaper],
  }),
  /** The revisions of a document; an unknown one has none. */
  "manuscript.revision.list": returns<
    { logicalId: string; revision: number; commandDigest?: string; digest: string; action: string; seq: number }[]
  >()({ params: readsDocument, errors: [...readsPaper] }),
  "manuscript.revision.get": returns<ManuscriptRevision>()({
    params: z.object({ projectId, manuscriptId, revision: whole("revision", 1) }),
    errors: [...readsPaper],
  }),
  "manuscript.revision.diff": returns<{ before: ManuscriptRevision; after: ManuscriptRevision }>()({
    params: z.object({ projectId, manuscriptId, a: whole("a", 1), b: whole("b", 1) }),
    errors: [...readsPaper],
  }),
  /** Like `manuscript.document.update`, and it can say which draft the client has seen: null for none. */
  "manuscript.revision.save": changedDocument({
    params: changesDocument({
      document: manuscriptDocument,
      expectedDraft: z.string({ error: "expectedDraft must be a string or null" }).nullable().optional(),
    }),
    errors: [...changesPaper],
  }),
  /** Makes an older revision the next one. */
  "manuscript.revision.restore": changedDocument({
    params: changesDocument({ revision: whole("revision", 1) }),
    errors: [...changesPaper],
  }),
  "manuscript.draft.get": returns<ManuscriptDraft | null>()({
    params: readsDocument,
    errors: [...readsPaper, "REVIEW_CONFLICT"],
  }),
  /** Needs a `requestId`. `previous` is the `fp` of the draft that this one takes the place of, left out if there is none. */
  "manuscript.draft.save": returns<ManuscriptDraft>()({
    params: changesDocument({
      text: text("text").max(2_000_000, { error: "text must have at most 2 000 000 characters" }),
      previous: text("previous").optional(),
    }),
    errors: [...changesPaper],
  }),
  "manuscript.draft.discard": returns<true>()({
    params: changesDocument({ previous: text("previous").optional() }),
    errors: [...changesPaper],
  }),
  /** Another result for a binding, of the same kind and unit. */
  "manuscript.rebind": changedDocument({
    params: changesDocument({ binding: manuscriptBinding }),
    errors: [...changesPaper],
  }),
  "manuscript.binding.remove": changedDocument({
    params: changesDocument({ key: logicalId("key") }),
    errors: [...changesPaper],
  }),
  "manuscript.applyChangeSet": changedDocument({ params: decidesDocument({}), errors: [...changesPaper] }),
  /** Takes the newest revision of the source that is cited at `at`. */
  "manuscript.citation.refresh": changedDocument({ params: changesDocument({ at: place }), errors: [...changesPaper] }),
  /** Why the number at `at` needs no result. With the role "citation" it is from the citation at `citationAt`. */
  "manuscript.classify": changedDocument({
    params: changesDocument({
      at: place,
      role: z.enum(["constant", "example", "structural", "citation"], {
        error: "role must be constant, example, structural or citation",
      }),
      citationAt: optional(whole("citationAt")),
    }),
    errors: [...changesPaper],
  }),
  /** One file of a document as text, at most 1 MiB. */
  "manuscript.export.source": returns<{
    content: string;
    sha256: string;
    format: "tex" | "md" | "bib";
    revision: number;
  }>()({
    params: z.strictObject({
      ...documentHead,
      mode: documentMode,
      format: z.enum(["tex", "md", "bib"], { error: "format must be tex, md or bib" }),
    }),
    errors: [...readsPaper, "REVIEW_CONFLICT", ineligible, "RESOURCE_LIMIT_EXCEEDED"],
  }),
  "manuscript.list": returns<FragmentHead[]>()({ params: z.strictObject({ projectId }), errors: [...readsPaper] }),
  "manuscript.get": returns<FragmentHead>()({
    params: z.strictObject({ projectId, fragmentId }),
    errors: [...readsPaper],
  }),
  "manuscript.history": returns<RecordedFragment[]>()({
    params: z.strictObject({ projectId, fragmentId }),
    errors: [...readsPaper],
  }),
  /** Puts a result into a document, at its end or at `at`; or makes a fragment with it. */
  "manuscript.bind": changedManuscript({
    params: forDocumentOr(
      changesDocument({ binding: manuscriptBinding, at: optional(place) }),
      changesFragment({
        ...fragmentText,
        attemptId: text("attemptId"),
        artifactId: text("artifactId"),
        historical: flag("historical"),
      }),
    ),
    errors: [...changesPaper, ineligible],
  }),
  "manuscript.proposeUpdate": changedManuscript({
    params: forDocumentOr(decidesDocument({}), changesFragment({ ...fragmentText, artifactId: filter("artifactId") })),
    errors: [...changesPaper, ineligible],
  }),
  "manuscript.acceptUpdate": changedManuscript({
    params: forDocumentOr(decidesDocument({}), changesFragment({})),
    errors: [...changesPaper],
  }),
  "manuscript.keepPrevious": changedManuscript({
    params: forDocumentOr(decidesDocument({}), changesFragment({})),
    errors: [...changesPaper],
  }),
  /** Only a document keeps the reason. */
  "manuscript.markHistorical": changedManuscript({
    params: forDocumentOr(decidesDocument({ reason: requiredText("reason") }), changesFragment(fragmentText)),
    errors: [...changesPaper, ineligible],
  }),
  /** Writes a document, with a `requestId`, or all fragments into the new folder `dest`. Only a document can have a PDF. */
  "manuscript.export": returns<Publication | (FragmentsReport & { dest: string; hashes: Record<string, string> })>()({
    localOnly: "Local export only",
    params: forDocumentOr(
      changesDocument({ dest: outputFile, mode: documentMode.optional(), includePdf: includesPdf }),
      z.strictObject({ ...fragmentsExport, requestId, dest: outputFile }),
    ),
    errors: [...changesPaper, ineligible, "RESOURCE_LIMIT_EXCEEDED"],
  }),
  "manuscript.export.preview": returns<ManuscriptView | FragmentsReport>()({
    params: oneOfKinds({ projectId, manuscriptId: manuscriptId.optional() }, fields =>
      fields.manuscriptId === undefined ? z.strictObject(fragmentsExport) : readsDocument,
    ),
    errors: [...readsPaper, "REVIEW_CONFLICT"],
  }),
  "tex.status": returns<TexStatus>()({ params: z.object({}), errors: [] }),
  /** Left out, `mode` is "final", which a document with open issues refuses. Nothing is saved. */
  "tex.compile": returns<TexResult>()({
    params: z.strictObject({ ...documentHead, mode: optional(documentMode) }),
    errors: [...readsPaper, "REVIEW_CONFLICT", ineligible, "RESOURCE_LIMIT_EXCEEDED"],
  }),
  /** Ends the TeX run of the project, whoever started it. Whatever else is in the params, it must work. */
  "tex.cancel": returns<{ cancelled: boolean }>()({ params: z.object({ projectId }), errors: ["PROJECT_NOT_OPEN"] }),
};

type RpcMethodMap = typeof rpcMethods;

/** The name of a method in the map. */
export type RpcMethod = keyof RpcMethodMap;

/** The params of a method as its handler gets them, checked. */
export type RpcParamsOf<M extends RpcMethod> = z.output<RpcMethodMap[M]["params"]>;

export type RpcResultOf<M extends RpcMethod> = NonNullable<RpcMethodMap[M]["result"]>["type"];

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
 * `meta` or in `params`; `meta` wins, and then the field in `params` is not looked at. Only `looksUpRequestId` is different.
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
  const { projectId, requestId, ...fields } = spec.normalize?.(sent) ?? sent;
  // Any request may have these two. A schema that does not declare them does not get them, so a strict one has no objection.
  const { shape } = spec.params;
  const parsed = spec.params.safeParse({
    ...fields,
    ...("projectId" in shape ? { projectId: meta?.projectId ?? projectId } : {}),
    ...("requestId" in shape ? { requestId: spec.looksUpRequestId ? requestId : (meta?.requestId ?? requestId) } : {}),
  });
  if (!parsed.success) {
    const { issues } = parsed.error;
    // Named before a field that is missing: it may be the same one, misspelled.
    const unknown = issues.find(issue => issue.code === "unrecognized_keys");
    const message = unknown
      ? `Unknown field: ${unknown.keys.map(key => [...unknown.path, key].join(".")).join(", ")}`
      : (spec.invalid ?? issues[0].message);
    throw new ServiceError("INVALID_REQUEST", message, issues);
  }
  return parsed.data as RpcParamsOf<M>;
}
