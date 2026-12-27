import { z } from "zod";
import type { PermissionMode } from "./approvals.ts";
import { profileCredentialGrantSchema, type ProfileCredentialGrant } from "./credentials.ts";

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
