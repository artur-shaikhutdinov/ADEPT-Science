import { z } from "zod";
import type { PermissionMode } from "./approvals.ts";
import { profileCredentialGrantSchema, type ProfileCredentialGrant } from "./credentials.ts";
import type { FailureCode } from "./failures.ts";

export * from "./approvals.ts";
export * from "./comparison.ts";
export * from "./credentials.ts";
export * from "./data.ts";
export * from "./execution.ts";
export * from "./failures.ts";
export * from "./graph.ts";
export * from "./harness.ts";
export * from "./inbox.ts";
export * from "./journal.ts";
export * from "./plan-gate.ts";
export * from "./primitives.ts";
export * from "./reproducibility.ts";
export * from "./results.ts";
export * from "./review.ts";
export * from "./science.ts";
export * from "./threads.ts";
export * from "./transport.ts";
export * from "./turns.ts";

/**
 * UX-01 (#80): progress of `host.sample.open`, sent as `evt` frames with `streamId = progressId` and
 * `provisional: true` to the calling connection only. Frames are not journaled and never mean "ready": only the RPC
 * result does. A frame announces the step that is starting; it is sent after the previous step's result is journaled.
 */
export const SAMPLE_PROGRESS_TOPIC = "host.sample.progress";
const invalidProgressId = "progressId must be 1-64 characters of [A-Za-z0-9_-]";
export const sampleProgressIdSchema = z
  .string({ error: invalidProgressId })
  .regex(/^[A-Za-z0-9_-]{1,64}$/, { error: invalidProgressId });
export const sampleKindSchema = z.enum(["oscillator", "gallery", "manuscript"]);
export const sampleProgressSchema = z
  .object({
    sample: sampleKindSchema,
    stage: z.enum(["preparing", "run", "calibration"]),
    attemptId: z.string().min(1).max(64).optional(),
    step: z.number().int().min(0),
    totalSteps: z.number().int().min(1),
    /** The project's journal length when the frame was sent (0 while a sample is built outside the host). */
    sequence: z.number().int().min(0),
  })
  .strict()
  .refine(v => v.step <= v.totalSteps, { message: "step exceeds totalSteps" });
export type SampleKind = z.infer<typeof sampleKindSchema>;
export type SampleProgress = z.infer<typeof sampleProgressSchema>;

// --- V-05 workspace inspection, interactive terminal, and client outbox types ---

export type WorkspaceFileEntry = {
  path: string;
  name: string;
  kind: "file" | "dir";
  sizeBytes?: number;
};

export type WorkspaceFileContent = {
  /** As the client sent it, with forward slashes. */
  path: string;
  content: string;
  /** Of the whole file, like the digest, also when the content is cut off. */
  sizeBytes: number;
  digest: string;
  truncated: boolean;
};

export type WorkspaceGitStatus = {
  isGitRepo: boolean;
  branch: string | null;
  entries: Array<{ status: string; path: string }>;
  /** Set when git was not run because its hardening could not be guaranteed (#51), e.g. "git>=2.31 required". */
  gitUnavailable?: string;
};

export type WorkspaceDiffResult = {
  isGitRepo: boolean;
  diff: string;
  untracked: string[];
  /** See {@link WorkspaceGitStatus.gitUnavailable}. */
  gitUnavailable?: string;
};

export type TerminalSessionInfo = {
  terminalId: string;
  projectId: string;
  cwd: string;
  shell: string;
  pid: number;
  cols: number;
  rows: number;
  ptyGeneration: number;
  backend: "node-pty";
  state: "running" | "exited";
  exitCode: number | null;
};

/** What a terminal has shown until the event with this `seq`. */
export type TerminalReplay = {
  buffer: string;
  seq: number;
  ptyGeneration: number;
  cols: number;
  rows: number;
  isReplay: true;
};

export type TerminalDataEvent = {
  terminalId: string;
  projectId: string;
  stream: "stdout" | "stderr" | "system";
  data: string;
  seq: number;
  ptyGeneration: number;
  isReplay?: boolean;
};

export const profileModelDefaultSchema = z.object({
  defaultModel: z.string().max(256).nullable().optional(),
  defaultReasoning: z.enum(["low", "medium", "high", "extra_high", "max"]).optional(),
  enabled: z.boolean().optional(),
});

export type ProfileModelDefault = z.infer<typeof profileModelDefaultSchema>;

export const hostConfigMetadataSchema = z.object({
  schemaVersion: z.number().int().min(1).default(1),
  revision: z.number().int().min(0).default(0),
  updatedAt: z.string().max(128),
  migratedFromLocalStorageAt: z.string().max(128).nullable().optional(),
});

export type HostConfigMetadata = z.infer<typeof hostConfigMetadataSchema>;

export const hostConfigSchema = z.object({
  meta: hostConfigMetadataSchema,
  reviewerHarness: z.string().trim().min(1).max(128).default("kimi"),
  reviewerModelPin: z.string().trim().max(256).nullable().default(null),
  // Decision B: "full" is strictly forbidden as defaultPermissionMode
  defaultPermissionMode: z.enum(["supervised", "auto-edit", "auto"]).default("supervised"),
  // Decision B: initial ceiling defaults strictly to "supervised"
  maxPermissionCeiling: z.enum(["supervised", "auto-edit", "auto", "full"]).default("supervised"),
  requirePlanGateForMutating: z.boolean().default(true),
  // Decision B: automatic fallback to verified model is off by default
  allowFallbackToVerifiedModel: z.boolean().default(false),
  preferredHarness: z.string().trim().min(1).max(128).default("codex"),
  profileModelDefaults: z.record(z.string(), profileModelDefaultSchema).default({}),
  profileCredentialGrants: z.record(z.string(), profileCredentialGrantSchema).default({}),
  languages: z
    .object({
      ui: z.enum(["en", "ru"]).default("en"),
      agent: z.enum(["en", "ru"]).default("en"),
      manuscript: z.enum(["en", "ru"]).default("en"),
    })
    .default({ ui: "en", agent: "en", manuscript: "en" }),
});

export type HostConfig = z.infer<typeof hostConfigSchema>;

/** What `host.config.update` changes. Models and grants are added to the saved ones or replace them, by agent. */
export type HostConfigPatch = {
  reviewerHarness?: string;
  reviewerModelPin?: string | null;
  defaultPermissionMode?: "supervised" | "auto-edit" | "auto";
  maxPermissionCeiling?: PermissionMode;
  requirePlanGateForMutating?: boolean;
  allowFallbackToVerifiedModel?: boolean;
  preferredHarness?: string;
  profileModelDefaults?: Record<string, ProfileModelDefault>;
  profileCredentialGrants?: Record<string, ProfileCredentialGrant>;
  languages?: Partial<HostConfig["languages"]>;
};

/**
 * Why the host started with the default settings although there was a `host-config.json`: it was invalid and is kept as
 * `file`, or `file` could not be read or moved aside, and then nothing is saved until the host restarts. `error` is the
 * code of the system error. Never holds anything from the content of the file, which may contain a secret.
 */
export type HostConfigProblem =
  { kind: "moved"; file: string } | { kind: "unreadable" | "unmovable"; file: string; error: string };

export type HostConfigSubscribeResult = {
  streamId: string;
  config: HostConfig;
  configProblem?: HostConfigProblem;
};

export function defaultHostConfig(now = new Date().toISOString()): HostConfig {
  return {
    meta: {
      schemaVersion: 1,
      revision: 0,
      updatedAt: now,
      migratedFromLocalStorageAt: null,
    },
    reviewerHarness: "kimi",
    reviewerModelPin: null,
    defaultPermissionMode: "supervised",
    maxPermissionCeiling: "supervised",
    requirePlanGateForMutating: true,
    allowFallbackToVerifiedModel: false,
    preferredHarness: "codex",
    profileModelDefaults: {},
    profileCredentialGrants: {},
    languages: {
      ui: "en",
      agent: "en",
      manuscript: "en",
    },
  };
}

/**
 * Host-owned project registry (`<hostDir>/projects.json`, FUN-03). It is kept apart from `host-config.json`
 * so that opening or closing a project never bumps the policy revision, and a broken list never resets policy.
 */
export const MAX_REGISTRY_OPEN_PROJECTS = 32;
export const MAX_RECENT_PROJECTS = 20;
/** The same three samples as host.sample.open and its progress frames (UX-01). */
export const sampleProjectKindSchema = sampleKindSchema;
export type SampleProjectKind = z.infer<typeof sampleProjectKindSchema>;

const registryProjectIdSchema = z.string().regex(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
const registryRootSchema = z.string().min(1).max(4096);
const registryTimeSchema = z.string().max(128);

export const hostProjectRegistryOpenEntrySchema = z.object({
  root: registryRootSchema,
  projectId: registryProjectIdSchema,
  openedAt: registryTimeSchema,
});
export type HostProjectRegistryOpenEntry = z.infer<typeof hostProjectRegistryOpenEntrySchema>;

export const hostProjectRegistryRecentEntrySchema = z.object({
  root: registryRootSchema,
  projectId: registryProjectIdSchema,
  lastOpenedAt: registryTimeSchema,
  closedAt: registryTimeSchema.optional(),
  sampleKind: sampleProjectKindSchema.optional(),
});
export type HostProjectRegistryRecentEntry = z.infer<typeof hostProjectRegistryRecentEntrySchema>;

export const hostProjectRegistrySchema = z.object({
  schema: z.literal(1),
  open: z.array(hostProjectRegistryOpenEntrySchema).max(MAX_REGISTRY_OPEN_PROJECTS),
  recent: z.array(hostProjectRegistryRecentEntrySchema).max(MAX_RECENT_PROJECTS),
});
export type HostProjectRegistry = z.infer<typeof hostProjectRegistrySchema>;

/** One `recent[]` row of `host.projects.list`. */
export type HostRecentProject = HostProjectRegistryRecentEntry & {
  /** The project can be opened again: it is open, or its `.adept/project.json` holds the remembered `projectId` (samples are checked the same way). */
  available: boolean;
  isOpen: boolean;
};

/** A remembered project that the host did not reopen at startup. */
export type HostRestoreSkip = {
  root: string;
  projectId: string;
  code: FailureCode;
  message: string;
  /** `details` of the failure, if it has any. */
  details?: unknown;
};

/** `restore` in `host.projects.list`: `at` is null when this host did not run a restore. */
export type HostRestoreReport = { at: string | null; skipped: HostRestoreSkip[] };
