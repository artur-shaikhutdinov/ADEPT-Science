import { z } from "zod";
import { ServiceError, type FailureCode, type RpcReqFrame } from "./browser.ts";
import { comparisonMethods } from "./rpc/comparison.ts";
import { dataMethods } from "./rpc/data.ts";
import { execMethods } from "./rpc/exec.ts";
import { graphMethods } from "./rpc/graph.ts";
import { harnessMethods } from "./rpc/harness.ts";
import { hostMethods } from "./rpc/host.ts";
import { libraryMethods } from "./rpc/library.ts";
import { manuscriptMethods } from "./rpc/manuscript.ts";
import { profilesMethods } from "./rpc/profiles.ts";
import { projectsMethods } from "./rpc/projects.ts";
import { reviewMethods } from "./rpc/review.ts";
import { samplesMethods } from "./rpc/samples.ts";
import { scienceMethods } from "./rpc/science.ts";
import { settingsMethods } from "./rpc/settings.ts";
import type { RpcMethodSpec } from "./rpc/shared.ts";
import { threadsMethods } from "./rpc/threads.ts";
import { workspaceMethods } from "./rpc/workspace.ts";
import { zoteroMethods } from "./rpc/zotero.ts";

export type { RpcMethodSpec } from "./rpc/shared.ts";
export { comparisonSnapshotInput } from "./rpc/comparison.ts";
export type {
  ComparisonSnapshotInput,
  ResourceComparison,
  StoredComparison,
  ComparisonSnapshot,
} from "./rpc/comparison.ts";
export type { TableSource } from "./rpc/data.ts";
export type { ExecRunStartResult, ExecRunStatus, ExecRunLogs, LogJob, LogLines } from "./rpc/exec.ts";
export type { AttemptEvidence, ArtifactListItem, GraphImpact } from "./rpc/graph.ts";
export type {
  SessionStartResult,
  SessionListItem,
  TurnSendResult,
  TurnQueueResult,
  TurnCancelResult,
  TurnUnqueueResult,
  ApprovalDecideResult,
  PlanStepInput,
} from "./rpc/harness.ts";
export type { HostInfo } from "./rpc/host.ts";
export type {
  CitationRevision,
  LibraryPage,
  CitationCheck,
  LibraryAttachment,
  LibraryMaterial,
} from "./rpc/library.ts";
export type {
  ManuscriptRevision,
  ManuscriptView,
  ManuscriptSummary,
  ManuscriptDraft,
  ManuscriptFragment,
  FragmentHead,
  FragmentsReport,
  Publication,
  EpistemicNode,
  TexStatus,
  TexResult,
} from "./rpc/manuscript.ts";
export type { HarnessLiveProbeResult } from "./rpc/profiles.ts";
export type {
  AttemptSummary,
  ProjectSummary,
  JournalSubscribeResult,
  JournalVerifyResult,
  HostProjectListItem,
  HostProjectsListResult,
  HostProjectsOpenResult,
  HostProjectTrustSetResult,
} from "./rpc/projects.ts";
export type { EvidencePacketPreview, ReviewDispatchResult } from "./rpc/review.ts";
export type { SampleOpenResult } from "./rpc/samples.ts";
export type { CasVerifyResult } from "./rpc/science.ts";
export type { KeychainSetResult, KeychainDeleteResult } from "./rpc/settings.ts";
export type { StreamTail } from "./rpc/workspace.ts";
export type {
  ZoteroRecord,
  ZoteroChangesPage,
  ZoteroPlan,
  ZoteroSyncResult,
  ZoteroRecordChanged,
} from "./rpc/zotero.ts";

/**
 * The RPC method map (R2, #62): what a host method takes, returns and refuses. The web client, the CLI and `HostClient`
 * take their types from it, and the host checks the params of a request against it before it does anything else.
 *
 * It has every method of the host but `host.hello`, which signs a client in, and the host refuses any other name. To add
 * a method:
 * 1. Write down what every client sends today. The schema must accept all of it.
 * 2. Add an entry to its family in `rpc/`, in the file with the same name as the one that has its handler. If clients name
 *    the type of the result, add it to the exports below. Use `optional()` for a field that may be left out. Unknown fields
 *    are dropped, so older and newer clients keep working. A method refuses them (`z.strictObject`) if without the field it
 *    would do something else than the client meant: calculate, save or export another thing, or, with a misspelled
 *    `permissionMode`, give an agent more rights. Declare `projectId` and `requestId` only if the method uses them, any
 *    client may send them anyway; the host answers PROJECT_NOT_OPEN before it checks the other params of a method that
 *    declares `projectId`.
 * 3. Add its handler to the table of its family in `apps/server/src/handlers/`. The compiler reports a missing handler,
 *    and a result that does not match.
 * 4. Add its rows to `INVALID` in `test/rpc-method-params.test.ts`, which does not compile without them.
 *
 * A client that knows the name of a method only at runtime calls it with `requestByName`, without types.
 *
 * If only a local client may call the method, say so in `localOnly`: a check in the handler comes after that of the params.
 */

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

export const rpcMethods = {
  ...comparisonMethods,
  ...dataMethods,
  ...execMethods,
  ...graphMethods,
  ...harnessMethods,
  ...hostMethods,
  ...libraryMethods,
  ...manuscriptMethods,
  ...profilesMethods,
  ...projectsMethods,
  ...reviewMethods,
  ...samplesMethods,
  ...scienceMethods,
  ...settingsMethods,
  ...threadsMethods,
  ...workspaceMethods,
  ...zoteroMethods,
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
