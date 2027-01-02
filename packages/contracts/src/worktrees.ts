import { z } from "zod";
import { sha256Schema } from "./primitives.ts";

export const worktreeFileName = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    name =>
      !/[\\:\x00-\x1f\ufffd]/.test(name) &&
      name.split("/").every(part => part !== "" && !/[. ]$/.test(part) && !/^\.(git|adept)$/i.test(part)),
  );
export const changeEntry = z.strictObject({
  path: worktreeFileName,
  status: z.string().length(2),
  selected: z.boolean(),
  digest: sha256Schema.nullable(),
  executable: z.boolean(),
});
export const worktreePreviewSchema = z.strictObject({
  head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  indexDigest: sha256Schema,
  changes: z.array(changeEntry).max(4096),
});
export type WorktreePreview = z.infer<typeof worktreePreviewSchema> & { reviewDigest: string };
export const experimentSnapshotSchema = worktreePreviewSchema.pick({ head: true, changes: true });
export type LineChange = { start: number; before: string; after: string };
export const applySelectionSchema = z.strictObject({
  choices: z
    .array(
      z.strictObject({
        path: worktreeFileName,
        resolveConflict: z.literal(true).optional(),
        hunks: z
          .array(z.number().int().min(0).max(511))
          .min(1)
          .max(512)
          .refine(xs => new Set(xs).size === xs.length)
          .optional(),
      }),
    )
    .max(512)
    .refine(xs => new Set(xs.map(c => c.path)).size === xs.length)
    .optional(),
  worktreeId: z.uuid(),
  reviewDigest: sha256Schema,
  paths: z
    .array(worktreeFileName)
    .min(1)
    .max(512)
    .refine(paths => new Set(paths).size === paths.length),
});
export const checkpointEntrySchema = z.strictObject({
  path: worktreeFileName,
  primary: sha256Schema.nullable(),
  experiment: sha256Schema.nullable(),
  primaryExecutable: z.boolean(),
  experimentExecutable: z.boolean(),
});
export const applyCheckpointSchema = applySelectionSchema
  .extend({
    head: worktreePreviewSchema.shape.head,
    indexDigest: sha256Schema,
    files: z.array(checkpointEntrySchema).min(1).max(512),
  })
  .refine(x => x.paths.length === x.files.length && x.files.every((f, i) => f.path === x.paths[i]));
export type ApplyCheckpoint = z.infer<typeof applyCheckpointSchema>;
export type ApplySelection = z.infer<typeof applySelectionSchema>;
export const applyDecisionSchema = z.strictObject({ checkpointId: z.uuid(), status: z.enum(["applied", "restored"]) });
export type ApplyReceipt = z.infer<typeof applyDecisionSchema> & { eventId: string };
export type WorktreeCheckpoint = {
  checkpointId: string;
  worktreeId: string;
  paths: string[];
  status: "pending" | "applied" | "restored";
};
export type WorktreeDiff = {
  worktreeId: string;
  snapshot: string;
  primaryIndex: string;
  experimentIndex: string;
  files: Array<{
    path: string;
    primary: string | null;
    experiment: string | null;
    primaryExecutable: boolean;
    experimentExecutable: boolean;
    hunks?: LineChange[];
    state: "ready" | "conflict" | "applied";
  }>;
  reviewDigest: string;
};
export const worktreeSelection = z.strictObject({
  includeNew: z.array(worktreeFileName).max(4096).default([]),
  excludeTracked: z.array(worktreeFileName).max(4096).default([]),
});
export const createWorktreeSchema = worktreeSelection.extend({ reviewDigest: sha256Schema });
export const worktreeIntentSchema = createWorktreeSchema.extend({
  worktreeId: z.uuid(),
  snapshot: sha256Schema,
  head: worktreePreviewSchema.shape.head,
  objects: z.array(sha256Schema).max(4096),
});
export const worktreeCompletionSchema = z.strictObject({ worktreeId: z.uuid(), status: z.enum(["created", "failed"]) });
export type WorktreeCreation = z.infer<typeof createWorktreeSchema>;
export type WorktreeInfo = {
  worktreeId: string;
  head: string;
  snapshot: string;
  status: "creating" | "created" | "failed" | "removed";
};
export const worktreeRemovalSchema = z.strictObject({ worktreeId: z.uuid(), snapshot: sha256Schema });
export type WorktreeRemoval = z.infer<typeof worktreeRemovalSchema>;
export type WorktreeRemovalReceipt = WorktreeRemoval & {
  eventId: string;
};

export const gitStep = z.enum(["author", "experiment", "merge"]);
export const gitApproval = z.strictObject({ worktreeId: z.uuid(), step: gitStep, reviewDigest: sha256Schema });
export type GitApproval = z.infer<typeof gitApproval>;
export const gitIntent = gitApproval.extend({
  base: worktreePreviewSchema.shape.head,
  parent: worktreePreviewSchema.shape.head,
  target: worktreePreviewSchema.shape.head,
  ref: z
    .string()
    .max(256)
    .regex(/^refs\/heads\/[^\x00-\x1f\x7f ~^:?*[\\]+$/)
    .refine(r => !r.includes("..") && !r.endsWith(".") && !r.endsWith(".lock")),
  objects: z.array(sha256Schema).max(4096),
  diff: sha256Schema,
  files: z.array(checkpointEntrySchema).max(4096),
  primaryIndex: sha256Schema,
});
export const worktreeGitCompletedSchema = z.strictObject({
  intentId: z.uuid(),
  aborted: z.boolean().optional(),
  reviewDigest: sha256Schema.optional(),
  commit: worktreePreviewSchema.shape.head.optional(),
});
export type GitPlan = GitApproval & {
  recovery?: "complete" | "rollback";
  base: string;
  parent: string;
  ref: string;
  patch: string;
  paths: string[];
  message: string;
  author: string;
  target: string;
};
export type GitStepReceipt = GitApproval & { commit: string; ref: string };
