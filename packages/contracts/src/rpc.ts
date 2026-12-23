import { z } from "zod";
import {
  ServiceError,
  type ApprovalDecision,
  type ApprovalHistoryItem,
  type FailureCode,
  type HostRecentProject,
  type HostRestoreReport,
  type RpcReqFrame,
} from "./browser.ts";

/**
 * The RPC method map (R2, #62): what a host method takes, returns and refuses. The web client, the CLI and `HostClient`
 * take their types from it, and the host checks the params of these methods against it before it does anything else.
 *
 * Methods move here one by one; a method that is not in the map works as before, with untyped params and result. To
 * add one:
 * 1. Write down what every client sends today. The schema must accept all of it.
 * 2. Add an entry to `rpcMethods`. Use `optional()` for a field that may be left out. Unknown fields are dropped, never
 *    refused, so older and newer clients keep working. Declare `projectId` and `requestId` only if the method uses them.
 * 3. Move its `case` in `apps/server/src/host.ts` to `rpcHandlers`. The compiler reports a missing handler, and a
 *    result that does not match.
 * 4. Add its rows to `INVALID` in `test/rpc-method-params.test.ts`, which does not compile without them.
 */

/** Marks the result type of a method. It is never set: results are not checked at runtime. */
type ResultType<R> = { readonly type: R };

export type RpcMethodSpec<P extends z.ZodType, R> = {
  readonly params: P;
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
  <P extends z.ZodType>(spec: { params: P; errors: readonly FailureCode[] }): RpcMethodSpec<P, R> =>
    spec;

/** A field that may be left out. `null` counts as left out: the host has always read it that way. */
const optional = <T extends z.ZodType>(schema: T) => schema.nullish();
const text = (name: string) => z.string({ error: `${name} must be a string` });
/** Kept as it came, not trimmed. */
const requiredText = (name: string) =>
  z.string({ error: `${name} is required` }).refine(value => value.trim().length > 0, { error: `${name} is required` });

/** The ID of an open project, or its root directory (`adept host-close PROJECT`). */
const projectId = requiredText("projectId");
/** Identifies a retried command. Empty means that the host picks the ID. */
const requestId = optional(text("requestId"));

const approvalDecisions = ["allow-once", "allow-session", "deny", "revoked"] as const satisfies ApprovalDecision[];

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

export type ApprovalDecideResult = {
  approvalId: string;
  sessionId: string;
  turnId: string;
  decision: ApprovalDecision;
  seq: number;
};

export const rpcMethods = {
  "host.projects.list": returns<HostProjectsListResult>()({
    params: z.object({}),
    errors: ["RECOVERY_REQUIRED"],
  }),
  "host.projects.open": returns<HostProjectsOpenResult>()({
    params: z.object({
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
      "CORRUPT_STORE",
      "RECOVERY_REQUIRED",
    ],
  }),
  "host.projects.close": returns<{ closed: string }>()({
    params: z.object({ projectId }),
    errors: ["PROJECT_NOT_OPEN", "ATTEMPT_ACTIVE", "RECOVERY_REQUIRED"],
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
  const fields = given as Record<string, unknown>;
  const parsed = rpcMethods[method].params.safeParse({
    ...fields,
    projectId: meta?.projectId ?? fields.projectId,
    requestId: meta?.requestId ?? fields.requestId,
  });
  if (!parsed.success) {
    const { issues } = parsed.error;
    throw new ServiceError("INVALID_REQUEST", issues[0].message, issues);
  }
  return parsed.data as RpcParamsOf<M>;
}
