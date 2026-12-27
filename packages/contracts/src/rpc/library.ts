import { z } from "zod";
import { sourceInput, type CitationRecord } from "../paperInput.ts";
import {
  returns,
  optional,
  text,
  requiredText,
  projectId,
  requestId,
  whole,
  objectAsSent,
  citationId,
  changesPaper,
  readsPaper,
} from "./shared.ts";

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

export const libraryMethods = {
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
};
