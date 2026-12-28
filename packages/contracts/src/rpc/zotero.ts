import { z } from "zod";
import { citationPreview, collectionPreview, materialPreview, zoteroConnection, zoteroKey } from "../zoteroInput.ts";
import type { CitationRevision, LibraryAttachment, LibraryMaterial } from "./library.ts";
import {
  returns,
  optional,
  text,
  projectId,
  requestId,
  flag,
  whole,
  oneOfKinds,
  citationId,
  changesPaper,
  readsPaper,
} from "./shared.ts";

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

export const zoteroMethods = {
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
      /** Overwrites the fields in conflict. Without it a plan with such fields fails with `ZoteroConflicts`. */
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
};
