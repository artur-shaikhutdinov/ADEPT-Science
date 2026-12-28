import { z } from "zod";
import { sha256Schema, type ComparisonAttemptSide } from "../browser.ts";
import type { ManuscriptBinding } from "../paper.ts";
import {
  returns,
  optional,
  text,
  notAnObject,
  requiredText,
  asSent,
  numeric,
  projectId,
  requestId,
  flag,
  resourceRef,
  cancelOperation,
  outputFile,
} from "./shared.ts";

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
export type StoredComparison = Omit<ResourceComparison, "table" | "refs" | "query"> & {
  refs: ComparisonSnapshotInput["refs"];
  query?: ComparisonSnapshotInput["query"];
  algorithm: string;
  direction: string;
  confirmed: boolean;
  table?: { counts: Record<string, number>; first100: Record<string, unknown>[] };
};
export type ComparisonSnapshot = { snapshotId: string; report: StoredComparison };
/** Only results have a newer one to follow, so `ref` never names a dataset. */
export type SnapshotSource = {
  state: string;
  ref?: Extract<ComparisonSnapshotInput["refs"][0], { attemptId: string }>;
};

export const comparisonMethods = {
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
  "comparison.snapshot.sources": returns<{ sides: SnapshotSource[] }>()({
    params: namesSnapshot,
    errors: [...readsSnapshot],
  }),
};
