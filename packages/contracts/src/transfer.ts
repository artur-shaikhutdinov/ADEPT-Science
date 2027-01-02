import { z } from "zod";
import { sha256Schema } from "./primitives.ts";

/** Internal archive container format identifier for `.adept` v1 ZIP64 snapshots. */
export const PROJECT_ARCHIVE_FORMAT = "adept.science.project" as const;

/** First uncompressed ZIP entry `mimetype` value (internal identifier, not IANA-registered). */
export const PROJECT_ARCHIVE_MIMETYPE = "application/vnd.adept.science.project+zip" as const;

/** Current supported `.adept` archive container version. */
export const PROJECT_ARCHIVE_VERSION = 1 as const;

/** Hard upper bound on `manifest.json` byte size (1 MiB, Doc 51 §3). */
export const PROJECT_ARCHIVE_MAX_MANIFEST_BYTES = 1024 * 1024;

/** Maximum byte size for legacy JSON schema 2 archives accepted on read (128 MiB). */
export const LEGACY_JSON_ARCHIVE_MAX_BYTES = 128 * 1024 * 1024;

/** Event topic for streaming transfer progress notifications keyed by `operationId`. */
export const TRANSFER_PROGRESS_TOPIC = "project.transfer.progress" as const;

/**
 * Features known to this reader build. Any archive listing a feature outside this set in
 * `manifest.requiredFeatures` is rejected fail-closed with `PROJECT_TOO_NEW` before writing.
 */
export const PROJECT_ARCHIVE_SUPPORTED_FEATURES = [
  "zip64",
  "cas-sha256",
  "workspace-snapshot",
  "external-links",
  "git-revisions",
  "git-bundle",
  "streams",
] as const;

export type ProjectArchiveFeature = (typeof PROJECT_ARCHIVE_SUPPORTED_FEATURES)[number];

/** Non-negative integer encoded as an exact base-10 string for 64-bit sizes and offsets in JSON. */
export const decimalUintStringSchema = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,20})$/, "Expected unsigned decimal integer string");

const uuidSchema = z.string().regex(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, "Expected lowercase UUID");

export const transferDirectionSchema = z.enum(["export", "import"]);
export type TransferDirection = z.infer<typeof transferDirectionSchema>;

export const transferFormatSchema = z.enum(["adept", "directory", "json"]);
export type TransferFormat = z.infer<typeof transferFormatSchema>;

export const detectedArchiveFormatSchema = z.enum(["adept-zip", "legacy-json", "directory"]);
export type DetectedArchiveFormat = z.infer<typeof detectedArchiveFormatSchema>;

export const transferIssueSeveritySchema = z.enum(["info", "warning", "error"]);
export type TransferIssueSeverity = z.infer<typeof transferIssueSeveritySchema>;

export const transferIssueCodeSchema = z.enum([
  "SECRET_DETECTED",
  "EXTERNAL_DATA_MISSING",
  "EXTERNAL_DATA_UNAVAILABLE",
  "EXTERNAL_DATA_CHANGED",
  "EXTERNAL_DATA_RESTRICTED",
  "CORRUPT_STORE",
  "SNAPSHOT_CHANGED",
  "GIT_UNAVAILABLE",
  "GIT_DIRTY_TREE",
  "GIT_WORKTREE_ACTIVE",
  "GIT_LFS_POINTER",
  "GIT_SUBMODULE",
  "SKILL_COPY_RESTRICTED",
  "SKILL_NEEDS_REAPPROVAL",
  "TRUST_NOT_TRANSFERRED",
  "PERMISSIONS_RESET",
  "LEAN_REVERIFY_REQUIRED",
  "ENVIRONMENT_NOT_BUNDLED",
  "UNSUPPORTED_FEATURE",
  "UNSUPPORTED_VERSION",
  "PROJECT_ID_CONFLICT",
  "PATH_NOT_PORTABLE",
  "EXCLUDED_FILE",
  "QUOTA_EXCEEDED",
  "CANCELLED",
  "DISK_SPACE_LOW",
  "LEGACY_FORMAT",
  "ACTIVE_ATTEMPT_SNAPSHOT",
]);
export type TransferIssueCode = z.infer<typeof transferIssueCodeSchema>;

export const transferIssueSchema = z.strictObject({
  code: transferIssueCodeSchema,
  severity: transferIssueSeveritySchema,
  message: z.string().min(1).max(2048),
  /** Safe identifier (never raw secret values or unredacted host filesystem paths). */
  subjectId: z.string().max(512).optional(),
  category: z.string().max(128).optional(),
  blocking: z.boolean().default(false),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type TransferIssue = z.infer<typeof transferIssueSchema>;

export const externalDataChoiceSchema = z.strictObject({
  datasetId: z.string().min(1).max(128),
  revision: z.number().int().min(1),
  digest: sha256Schema,
  mode: z.enum(["link", "embed"]),
});
export type ExternalDataChoice = z.infer<typeof externalDataChoiceSchema>;

export const externalDataPlanItemSchema = z.strictObject({
  datasetId: z.string().min(1).max(128),
  revision: z.number().int().min(1),
  digest: sha256Schema,
  bytes: decimalUintStringSchema,
  label: z.string().max(256),
  license: z.string().max(256).default(""),
  available: z.boolean(),
  distributionAllowed: z.boolean(),
  selectedMode: z.enum(["link", "embed"]),
  affectedResultIds: z.array(z.string().max(128)).default([]),
});
export type ExternalDataPlanItem = z.infer<typeof externalDataPlanItemSchema>;

export const gitTransferChoiceSchema = z.strictObject({
  mode: z.enum(["none", "revisions", "bundle"]).default("revisions"),
  refs: z.array(z.string().min(1).max(256)).max(256).optional(),
  includeWorktreeSnapshots: z.boolean().optional(),
});
export type GitTransferChoice = z.infer<typeof gitTransferChoiceSchema>;

export const transferOptionsSchema = z.strictObject({
  format: transferFormatSchema.default("adept"),
  externalData: z.array(externalDataChoiceSchema).max(1024).default([]),
  git: gitTransferChoiceSchema.default({ mode: "revisions" }),
  includeWorkspace: z.boolean().default(true),
  excludeWorkspacePaths: z.array(z.string().min(1).max(1024)).max(4096).default([]),
  includeStreams: z.boolean().default(true),
  includeThreads: z.boolean().default(true),
  /** Optional non-required components explicitly excluded after plan/leak review. */
  excludedOptionalIds: z.array(z.string().min(1).max(512)).max(1024).default([]),
  /** Conflict policy on import when projectId matches an already-open project. */
  onProjectIdConflict: z.enum(["fail", "inspect-only", "close-existing"]).optional(),
});
export type TransferOptions = z.infer<typeof transferOptionsSchema>;

/** Partial input shape for RPC callers that omit fields using defaults. */
export const transferOptionsInputSchema = z.strictObject({
  format: transferFormatSchema.optional(),
  externalData: z.array(externalDataChoiceSchema).max(1024).optional(),
  git: z
    .strictObject({
      mode: z.enum(["none", "revisions", "bundle"]).optional(),
      refs: z.array(z.string().min(1).max(256)).max(256).optional(),
      includeWorktreeSnapshots: z.boolean().optional(),
    })
    .optional(),
  includeWorkspace: z.boolean().optional(),
  excludeWorkspacePaths: z.array(z.string().min(1).max(1024)).max(4096).optional(),
  includeStreams: z.boolean().optional(),
  includeThreads: z.boolean().optional(),
  excludedOptionalIds: z.array(z.string().min(1).max(512)).max(1024).optional(),
  onProjectIdConflict: z.enum(["fail", "inspect-only", "close-existing"]).optional(),
});
export type TransferOptionsInput = z.infer<typeof transferOptionsInputSchema>;

export const transferEntryKindSchema = z.enum([
  "project-meta",
  "event-segment",
  "threads",
  "stream",
  "cas-object",
  "workspace-file",
  "external-data-link",
  "external-data-embedded",
  "git-revisions",
  "git-bundle",
  "skill-reference",
]);
export type TransferEntryKind = z.infer<typeof transferEntryKindSchema>;

export const transferEntryStorageSchema = z.enum(["store", "deflate", "external-link", "cas-dedup", "reference"]);
export type TransferEntryStorage = z.infer<typeof transferEntryStorageSchema>;

/** One bounded NDJSON line in `inventory.ndjson` (Doc 51 §3). */
export const transferEntrySchema = z.strictObject({
  kind: transferEntryKindSchema,
  path: z.string().min(1).max(1024),
  bytes: decimalUintStringSchema,
  sha256: sha256Schema,
  role: z.string().min(1).max(128),
  revision: z.string().max(128).optional(),
  storage: transferEntryStorageSchema,
  /** Target CAS path inside the archive when a logical entry deduplicates to a CAS object. */
  casPath: z.string().max(256).optional(),
  datasetId: z.string().max(128).optional(),
  datasetRevision: z.number().int().min(1).optional(),
  label: z.string().max(256).optional(),
  license: z.string().max(256).optional(),
  mode: z.number().int().min(0).max(0o777).optional(),
});
export type TransferEntry = z.infer<typeof transferEntrySchema>;

export const archiveExclusionSummarySchema = z.strictObject({
  category: z.string().min(1).max(128),
  count: z.number().int().nonnegative(),
  bytes: decimalUintStringSchema.optional(),
  reason: z.string().min(1).max(512),
  samplePaths: z.array(z.string().max(512)).max(16).optional(),
});
export type ArchiveExclusionSummary = z.infer<typeof archiveExclusionSummarySchema>;

export const archivePolicySummarySchema = z.strictObject({
  externalDataMode: z.enum(["links-only", "mixed", "embedded"]),
  embeddedExternalCount: z.number().int().nonnegative(),
  linkedExternalCount: z.number().int().nonnegative(),
  gitMode: z.enum(["none", "revisions", "bundle"]),
  workspaceIncluded: z.boolean(),
  streamsIncluded: z.boolean(),
  trustTransferred: z.literal(false),
  defaultPermissionMode: z.literal("supervised"),
  secretScanPassed: z.boolean(),
  secretScanVersion: z.number().int().min(1),
});
export type ArchivePolicySummary = z.infer<typeof archivePolicySummarySchema>;

export const archiveSkillSummarySchema = z.strictObject({
  sourceId: z.string().max(160),
  skillId: z.string().max(128),
  version: z.string().max(64),
  digest: sha256Schema,
  distribution: z.enum(["archived", "bundled", "reference"]),
  requires: z.array(z.string().max(64)).max(8),
});
export type ArchiveSkillSummary = z.infer<typeof archiveSkillSummarySchema>;

export const archiveGitManifestSummarySchema = z.strictObject({
  present: z.boolean(),
  head: z.string().max(128).nullable(),
  branch: z.string().max(256).nullable(),
  dirty: z.boolean(),
  worktreeCount: z.number().int().nonnegative(),
  hasLfs: z.boolean(),
  hasSubmodules: z.boolean(),
  bundleIncluded: z.boolean(),
  bundleRefs: z.array(z.string().max(256)).max(256).optional(),
});
export type ArchiveGitManifestSummary = z.infer<typeof archiveGitManifestSummarySchema>;

/**
 * Container manifest stored in `manifest.json` (<= 1 MiB, versioned independently from ResultManifest V2).
 * Unknown `minReaderVersion` or `requiredFeatures` fail-closed before extraction.
 */
export const projectArchiveManifestV1Schema = z.strictObject({
  format: z.literal(PROJECT_ARCHIVE_FORMAT),
  version: z.literal(PROJECT_ARCHIVE_VERSION),
  minReaderVersion: z.number().int().min(1),
  requiredFeatures: z.array(z.string().min(1).max(64)).max(64),
  projectId: uuidSchema,
  sequence: z.number().int().nonnegative(),
  schemaVersions: z.strictObject({
    project: z.number().int().min(2),
    maxEventSchema: z.number().int().min(2),
    threads: z.number().int().min(1).optional(),
    resultManifest: z.number().int().min(2).optional(),
  }),
  createdAt: z.string().min(1).max(128),
  producer: z.strictObject({
    name: z.string().min(1).max(128),
    version: z.string().min(1).max(64),
    platform: z.string().min(1).max(64).optional(),
  }),
  inventorySha256: sha256Schema,
  entryCount: z.number().int().nonnegative(),
  uncompressedBytes: decimalUintStringSchema,
  policy: archivePolicySummarySchema,
  exclusions: z.array(archiveExclusionSummarySchema).max(128),
  git: archiveGitManifestSummarySchema.optional(),
  skills: z.array(archiveSkillSummarySchema).max(512).optional(),
  activeAttemptIds: z.array(z.string().max(128)).max(256).optional(),
});
export type ProjectArchiveManifestV1 = z.infer<typeof projectArchiveManifestV1Schema>;

export const transferCompositionSummarySchema = z.strictObject({
  eventSegments: z.number().int().nonnegative(),
  eventCount: z.number().int().nonnegative(),
  casObjects: z.number().int().nonnegative(),
  casBytes: decimalUintStringSchema,
  workspaceFiles: z.number().int().nonnegative(),
  workspaceBytes: decimalUintStringSchema,
  streamFiles: z.number().int().nonnegative(),
  streamBytes: decimalUintStringSchema,
  hasThreads: z.boolean(),
  externalLinks: z.number().int().nonnegative(),
  embeddedExternalFiles: z.number().int().nonnegative(),
  embeddedExternalBytes: decimalUintStringSchema,
  gitMode: z.enum(["none", "revisions", "bundle"]),
  totalFiles: z.number().int().nonnegative(),
  totalUncompressedBytes: decimalUintStringSchema,
  estimatedArchiveBytes: decimalUintStringSchema,
});
export type TransferCompositionSummary = z.infer<typeof transferCompositionSummarySchema>;

export const transferGitPlanInfoSchema = z.strictObject({
  available: z.boolean(),
  isRepo: z.boolean(),
  head: z.string().max(128).nullable(),
  branch: z.string().max(256).nullable(),
  dirty: z.boolean(),
  dirtyCount: z.number().int().nonnegative(),
  worktreeCount: z.number().int().nonnegative(),
  hasLfs: z.boolean(),
  hasSubmodules: z.boolean(),
  selectedMode: z.enum(["none", "revisions", "bundle"]),
  refs: z.array(z.string().max(256)).max(256),
});
export type TransferGitPlanInfo = z.infer<typeof transferGitPlanInfoSchema>;

export const transferPlanSchema = z.strictObject({
  planId: z.string().min(1).max(128),
  direction: transferDirectionSchema,
  format: transferFormatSchema,
  projectId: z.string().min(1).max(128),
  sequence: z.number().int().nonnegative(),
  planDigest: sha256Schema,
  policyDigest: sha256Schema,
  inventoryDigest: sha256Schema.optional(),
  createdAt: z.string().min(1).max(128),
  expiresAt: z.string().min(1).max(128),
  /** True for unverified import previews before full verification & extraction. */
  unverified: z.boolean(),
  /** Opaque Desktop/Web transfer handle ID (never raw host paths on remote channels). */
  handleId: z.string().max(128).optional(),
  destHandleId: z.string().max(128).optional(),
  /** Safe display basename (never full host filesystem path). */
  displayName: z.string().max(256).optional(),
  freeDiskBytes: decimalUintStringSchema.optional(),
  requiredDiskBytes: decimalUintStringSchema.optional(),
  composition: transferCompositionSummarySchema,
  externalDatasets: z.array(externalDataPlanItemSchema).max(1024),
  git: transferGitPlanInfoSchema.optional(),
  exclusions: z.array(archiveExclusionSummarySchema).max(128),
  issues: z.array(transferIssueSchema).max(1024),
  canProceed: z.boolean(),
  manifest: projectArchiveManifestV1Schema.optional(),
  projectIdConflict: z.boolean().optional(),
});
export type TransferPlan = z.infer<typeof transferPlanSchema>;

export const transferPhaseSchema = z.enum([
  "queued",
  "planning",
  "snapshotting",
  "scanning",
  "bundling-git",
  "writing",
  "preflight",
  "extracting",
  "verifying",
  "replaying",
  "publishing",
  "cleaning-up",
  "completed",
  "cancelled",
  "failed",
]);
export type TransferPhase = z.infer<typeof transferPhaseSchema>;

export const transferOperationStateSchema = z.enum(["queued", "running", "completed", "cancelled", "failed"]);
export type TransferOperationState = z.infer<typeof transferOperationStateSchema>;

export const transferProgressSchema = z.strictObject({
  operationId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128).optional(),
  planId: z.string().min(1).max(128),
  direction: transferDirectionSchema,
  format: transferFormatSchema,
  projectId: z.string().max(128).optional(),
  state: transferOperationStateSchema,
  phase: transferPhaseSchema,
  bytesProcessed: decimalUintStringSchema,
  bytesTotal: decimalUintStringSchema,
  filesProcessed: z.number().int().nonnegative(),
  filesTotal: z.number().int().nonnegative(),
  currentLabel: z.string().max(256).optional(),
  startedAt: z.string().min(1).max(128),
  updatedAt: z.string().min(1).max(128),
  completedAt: z.string().max(128).optional(),
  errorCode: z.string().max(64).optional(),
  errorMessage: z.string().max(2048).optional(),
  hasReport: z.boolean().default(false),
});
export type TransferProgress = z.infer<typeof transferProgressSchema>;

export const transferStatusResultSchema = z.strictObject({
  operation: transferProgressSchema.nullable(),
  operations: z.array(transferProgressSchema),
});
export type TransferStatusResult = z.infer<typeof transferStatusResultSchema>;

export const restoreCategoryItemSchema = z.strictObject({
  kind: z.string().min(1).max(64),
  id: z.string().min(1).max(256),
  label: z.string().min(1).max(512),
  status: z.enum(["restored", "needs-reconnect", "excluded"]),
  reason: z.string().max(512).optional(),
  digest: sha256Schema.optional(),
  bytes: decimalUintStringSchema.optional(),
  affectedResultIds: z.array(z.string().max(128)).optional(),
});
export type RestoreCategoryItem = z.infer<typeof restoreCategoryItemSchema>;

export const missingExternalDatasetSchema = z.strictObject({
  datasetId: z.string().min(1).max(128),
  revision: z.number().int().min(1),
  digest: sha256Schema,
  bytes: decimalUintStringSchema,
  label: z.string().max(256),
  affectedResultIds: z.array(z.string().max(128)),
});
export type MissingExternalDataset = z.infer<typeof missingExternalDatasetSchema>;

export const restoreReportSchema = z.strictObject({
  operationId: z.string().min(1).max(128),
  direction: transferDirectionSchema,
  format: transferFormatSchema,
  projectId: z.string().min(1).max(128),
  sequence: z.number().int().nonnegative(),
  archiveSha256: sha256Schema.optional(),
  archiveBytes: decimalUintStringSchema.optional(),
  readOnly: z.boolean(),
  readOnlyReason: z.enum(["EXTERNAL_DATA_MISSING"]).optional(),
  trusted: z.boolean(),
  verifiedOnly: z.boolean().optional(),
  restored: z.array(restoreCategoryItemSchema),
  needsReconnect: z.array(restoreCategoryItemSchema),
  excluded: z.array(restoreCategoryItemSchema),
  missingExternalDatasets: z.array(missingExternalDatasetSchema),
  skillsRequiringApproval: z.array(archiveSkillSummarySchema),
  leanReverifyRequired: z.boolean(),
  gitBundleAvailable: z.boolean(),
  objectsVerified: z.number().int().nonnegative(),
  entriesVerified: z.number().int().nonnegative(),
  issues: z.array(transferIssueSchema),
  destinationDisplay: z.string().max(1024).optional(),
  completedAt: z.string().min(1).max(128),
});
export type RestoreReport = z.infer<typeof restoreReportSchema>;

export const archiveInspectResultSchema = z.strictObject({
  format: detectedArchiveFormatSchema,
  verified: z.literal(false),
  archiveBytes: decimalUintStringSchema,
  manifest: projectArchiveManifestV1Schema.optional(),
  legacy: z
    .strictObject({
      schema: z.literal(2),
      projectId: z.string(),
      eventCount: z.number().int().nonnegative(),
      objectCount: z.number().int().nonnegative(),
    })
    .optional(),
  entryCount: z.number().int().nonnegative(),
  hasGitBundle: z.boolean(),
  hasGitRevisions: z.boolean(),
  hasReadme: z.boolean(),
  issues: z.array(transferIssueSchema),
});
export type ArchiveInspectResult = z.infer<typeof archiveInspectResultSchema>;

export const archiveVerifyResultSchema = z.strictObject({
  ok: z.boolean(),
  format: detectedArchiveFormatSchema,
  archiveSha256: sha256Schema,
  archiveBytes: decimalUintStringSchema,
  projectId: z.string(),
  sequence: z.number().int().nonnegative(),
  objectsVerified: z.number().int().nonnegative(),
  entriesVerified: z.number().int().nonnegative(),
  uncompressedBytes: decimalUintStringSchema,
  missingExternalDatasets: z.array(missingExternalDatasetSchema),
  gitBundleVerified: z.boolean().optional(),
  issues: z.array(transferIssueSchema),
});
export type ArchiveVerifyResult = z.infer<typeof archiveVerifyResultSchema>;
