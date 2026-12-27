import { z } from "zod";
import type { FailureCode } from "./failures.ts";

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

/**
 * Host-owned project trust list (`<hostDir>/trust.json`, #53). Stored strictly in hostDir — never inside the
 * untrusted project's `.adept/`. Each entry binds both `root` and `projectId` so replacing a folder or copying
 * `.adept/` elsewhere never inherits trust.
 */
export const MAX_TRUSTED_PROJECTS = 256;
export const hostProjectTrustSourceSchema = z.enum(["created", "sample", "user"]);
export type HostProjectTrustSource = z.infer<typeof hostProjectTrustSourceSchema>;

export const hostProjectTrustEntrySchema = z.object({
  root: registryRootSchema,
  projectId: registryProjectIdSchema,
  trustedAt: registryTimeSchema,
  source: hostProjectTrustSourceSchema,
});
export type HostProjectTrustEntry = z.infer<typeof hostProjectTrustEntrySchema>;

export const hostProjectTrustStoreSchema = z.object({
  schema: z.literal(1),
  trusted: z.array(hostProjectTrustEntrySchema).max(MAX_TRUSTED_PROJECTS),
});
export type HostProjectTrustStore = z.infer<typeof hostProjectTrustStoreSchema>;
