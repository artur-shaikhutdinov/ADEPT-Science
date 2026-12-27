import { z } from "zod";
import {
  ServiceError,
  type FailureCode,
  type RpcReqFrame,
  epistemicNodeRecordSchema,
  type EpistemicNodeRecord,
  type StaleExplanation,
} from "./browser.ts";
import type { ManuscriptBinding, ManuscriptIssue } from "./paper.ts";
import { bindingInput, documentInput, logicalId, type ManuscriptDocument } from "./paperInput.ts";
import { comparisonMethods } from "./rpc/comparison.ts";
import { dataMethods } from "./rpc/data.ts";
import { execMethods } from "./rpc/exec.ts";
import { graphMethods } from "./rpc/graph.ts";
import { harnessMethods } from "./rpc/harness.ts";
import { hostMethods } from "./rpc/host.ts";
import { libraryMethods } from "./rpc/library.ts";
import { profilesMethods } from "./rpc/profiles.ts";
import { projectsMethods } from "./rpc/projects.ts";
import { reviewMethods } from "./rpc/review.ts";
import { samplesMethods } from "./rpc/samples.ts";
import { scienceMethods } from "./rpc/science.ts";
import { settingsMethods } from "./rpc/settings.ts";
import {
  type RpcMethodSpec,
  returns,
  optional,
  text,
  notAnObject,
  requiredText,
  projectId,
  requestId,
  filter,
  flag,
  outputFile,
  whole,
  objectAsSent,
  oneOfKinds,
  changesPaper,
  readsPaper,
} from "./rpc/shared.ts";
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

export const rpcMethods = {
  ...comparisonMethods,
  ...dataMethods,
  ...execMethods,
  ...graphMethods,
  ...harnessMethods,
  ...hostMethods,
  ...libraryMethods,
  ...profilesMethods,
  ...projectsMethods,
  ...reviewMethods,
  ...samplesMethods,
  ...scienceMethods,
  ...settingsMethods,
  ...threadsMethods,
  ...workspaceMethods,
  ...zoteroMethods,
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
