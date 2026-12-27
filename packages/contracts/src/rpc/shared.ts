// What more than one family of the RPC method map uses. Only for the files of this folder: `rpc.ts` passes on nothing of it
// but the type `RpcMethodSpec`.
import { z } from "zod";
import { ServiceError, type DataOperation, type FailureCode } from "../browser.ts";
import { logicalId } from "../paperInput.ts";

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

export const returns =
  <R>() =>
  <P extends z.ZodObject>(spec: Omit<RpcMethodSpec<P, R>, "result">): RpcMethodSpec<P, R> =>
    spec;

/** A field that may be left out. `null` counts as left out: the host has always read it that way. */
export const optional = <T extends z.ZodType>(schema: T) => schema.nullish();
export const text = (name: string) => z.string({ error: `${name} must be a string` });
/** The `error` of a strict object, which would also stand for an unknown field. */
export const notAnObject = (message: string) => (issue: { code: string }) =>
  issue.code === "invalid_type" ? message : undefined;
/** Kept as it came, not trimmed. */
export const requiredText = (name: string) =>
  z.string({ error: `${name} is required` }).refine(value => value.trim().length > 0, { error: `${name} is required` });

/**
 * Checks a field with a domain schema and keeps it as it came. The journal stores these fields untrimmed, and its
 * fingerprint of a request must not change, or a command repeated with the same `requestId` would be refused.
 */
export const asSent = <T extends z.ZodType>(schema: T) =>
  z.custom<z.input<T>>().superRefine((value, ctx) => {
    for (const { message, path } of schema.safeParse(value).error?.issues ?? []) {
      ctx.addIssue({ code: "custom", message, path: [...path] });
    }
  });

/** A field that a function of the domain checks and normalizes. Its `ServiceError` becomes the issue. A client sends `I`. */
export const checkedBy = <T, I = T>(validate: (value: unknown) => T) =>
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
export const numeric = (name: string) =>
  z.custom<number>().transform((value: unknown, ctx): number => {
    const n = typeof value === "string" && value.trim() ? Number(value) : value;
    if (typeof n === "number" && Number.isFinite(n)) return n;
    ctx.addIssue({ code: "custom", message: `${name} must be a number` });
    return z.NEVER;
  });

/** A text that a CLI user may write as a number in JSON: `{"attemptId": 1}`, `{"lhs": "x/x", "rhs": 1}`. */
export const textOrNumber = (name: string) =>
  z.union([z.string(), z.number()], { error: `${name} must be a string` }).transform(String);
export const requiredTextOrNumber = (name: string) =>
  z
    .union([z.string(), z.number()], { error: `${name} is required` })
    .transform(String)
    .pipe(requiredText(name));

/** The ID of an open project, or its root directory (`adept host-close PROJECT`). */
export const projectId = requiredText("projectId");
/** Identifies a retried command. Empty means that the host picks the ID. */
export const requestId = optional(text("requestId"));

/** An unknown value is no mistake: no node has it. Empty means any. */
export const filter = (name: string) => optional(text(name));

/** Any text: an unknown profile has an answer of its own, also an empty one. */
export const profileId = z.string({ error: "profileId is required" });

/** Ends any subscription of the client, whatever its method: a stream that is not its own, or none, ends nothing. */
export const unsubscribe = returns<{ unsubscribed: boolean }>()({
  params: z.object({
    /** Empty counts as left out. */
    streamId: optional(text("streamId")),
    /** The name of the same ID in the answer of `stream.subscribe`. Only used without a `streamId`. */
    subscriptionId: optional(text("subscriptionId")),
  }),
  errors: [],
});

export const flag = (name: string) => optional(z.boolean({ error: `${name} must be a boolean` }));

/**
 * What a client means: an artifact of a result by `attemptId`, or a revision of a dataset by `datasetId`. A field without
 * a value names nothing. One that names both is refused: only a result has checks, and whichever half counted, the client
 * could mean the other one. The other fields, for example a label, stay as they came: the target of a calibration, the
 * provenance of an export and the report of a comparison keep the whole reference, and a repeated request must match it.
 */
export const resourceRef = <T extends z.ZodRawShape>(name: string, fields: T) =>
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

/** An operation on the tables of a project. The answer is always about the last one, also if another one is named. */
export const operation = {
  projectId,
  id: optional(text("id")),
  /** The `operationKey` of the request, or the token of an import. */
  token: optional(text("token")),
};
/**
 * Stops the operation only if it is the one that is named: another window, or a calibration, may have started one since the
 * client looked. The answer is the state of the last operation, whether it was stopped or not.
 */
export const cancelOperation = returns<DataOperation>()({
  params: z
    .strictObject(operation)
    .refine(({ id, token }) => id || token, { error: "Name the operation to cancel by its id or its token" }),
  errors: ["PROJECT_NOT_OPEN"],
});

/** The file that an export writes. The host knows only the local client well enough to let it name one. */
export const outputFile = z
  .string({ error: "Local output required" })
  .refine(value => value.trim().length > 0, { error: "Local output required" });

/** A whole number, for example a revision. It is never converted: a repeated command must match the first one. */
export const whole = (name: string, min = 0) => {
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
export const objectAsSent = <T extends z.ZodType>(name: string, schema: T) =>
  z
    .custom<z.input<T>>()
    .superRefine((value, ctx) =>
      addIssues(ctx, schema, value, (message, path) => `${name}${path && "."}${path}: ${message}`),
    );
/** The params of a method that takes several kinds of them: `pick` says which schema they must match. They stay as sent. */
export const oneOfKinds = <S extends z.ZodRawShape>(shape: S, pick: (fields: Record<string, unknown>) => z.ZodType) =>
  z.looseObject(shape).superRefine((fields, ctx) => addIssues(ctx, pick(fields), fields));

export const citationId = logicalId("citationId");
/** The codes of a command on the library or a manuscript: it is recorded with a digest of its params, see `REQUEST_ID_REUSED`. */
export const changesPaper = [
  "PROJECT_NOT_OPEN",
  "REVIEW_CONFLICT",
  "REQUEST_ID_REUSED",
  "CORRUPT_STORE",
  "RECOVERY_REQUIRED",
] as const;
export const readsPaper = ["PROJECT_NOT_OPEN", "CORRUPT_STORE", "RECOVERY_REQUIRED"] as const;
