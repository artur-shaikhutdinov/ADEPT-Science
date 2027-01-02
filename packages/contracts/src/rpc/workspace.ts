import { skillLibraryCommand, type SkillLibraryReply } from "../skills.ts";
import { skillCopySchema, skillPolicyChangeSchema, type SkillPolicies, type SkillCopyReceipt } from "../skills.ts";
import { z } from "zod";
import { worktreeRemovalSchema, type WorktreeRemovalReceipt } from "../worktrees.ts";
import type { WorktreeCheckpoint } from "../worktrees.ts";
import { applySelectionSchema, type ApplyReceipt } from "../worktrees.ts";
import type { WorktreeDiff } from "../worktrees.ts";
import { worktreeSelection, createWorktreeSchema, type WorktreeInfo, type WorktreePreview } from "../worktrees.ts";
import { skillPinChangeSchema, type RecordedSkillPin } from "../skills.ts";
import type {
  SkillCatalog,
  TerminalReplay,
  TerminalSessionInfo,
  WorkspaceDiffResult,
  WorkspaceFileContent,
  WorkspaceFileEntry,
  WorkspaceGitStatus,
} from "../browser.ts";
import { returns, optional, text, requiredText, numeric, projectId, unsubscribe } from "./shared.ts";

/** Any text: an unknown terminal has an answer of its own, also an empty one. */
const terminalId = z.string({ error: "terminalId is required" });

import { gitApproval, type GitPlan, type GitStepReceipt } from "../worktrees.ts";
export const workspaceMethods = {
  "worktree.git.preview": returns<GitPlan>()({
    params: z.strictObject({ projectId, worktreeId: z.uuid() }),
    errors: ["PROJECT_NOT_OPEN", "UNAUTHORIZED", "CONFIG_CONFLICT"],
  }),
  "worktree.git.confirm": returns<GitStepReceipt>()({
    params: gitApproval.extend({ projectId, requestId: z.uuid() }),
    errors: ["PROJECT_NOT_OPEN", "UNAUTHORIZED", "CONFIG_CONFLICT", "REQUEST_ID_REUSED"],
  }),
  "worktree.checkpoints": returns<WorktreeCheckpoint[]>()({
    params: z.strictObject({ projectId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "worktree.apply": returns<ApplyReceipt>()({
    params: applySelectionSchema.extend({ projectId, requestId: requiredText("requestId").pipe(z.string().max(160)) }),
    errors: ["PROJECT_NOT_OPEN", "UNAUTHORIZED", "CONFIG_CONFLICT", "REQUEST_ID_REUSED"],
  }),
  "worktree.restore": returns<ApplyReceipt>()({
    params: z.strictObject({
      projectId,
      requestId: requiredText("requestId").pipe(z.string().max(160)),
      checkpointId: z.uuid(),
      preserveExternal: z.boolean().optional(),
    }),
    errors: ["PROJECT_NOT_OPEN", "UNAUTHORIZED", "CONFIG_CONFLICT", "REQUEST_ID_REUSED"],
  }),
  "worktree.diff": returns<WorktreeDiff>()({
    params: z.strictObject({ projectId, worktreeId: z.uuid() }),
    errors: ["PROJECT_NOT_OPEN", "UNAUTHORIZED", "CONFIG_CONFLICT"],
  }),
  "worktree.preview": returns<WorktreePreview>()({
    params: worktreeSelection.extend({ projectId }),
    errors: ["PROJECT_NOT_OPEN", "UNAUTHORIZED", "CONFIG_CONFLICT"],
  }),
  "worktree.create": returns<WorktreeInfo>()({
    params: createWorktreeSchema.extend({ projectId, requestId: requiredText("requestId").pipe(z.string().max(160)) }),
    errors: ["PROJECT_NOT_OPEN", "UNAUTHORIZED", "CONFIG_CONFLICT", "REQUEST_ID_REUSED"],
  }),
  "worktree.remove": returns<WorktreeRemovalReceipt>()({
    params: worktreeRemovalSchema.extend({ projectId, requestId: z.uuid() }),
    errors: ["ATTEMPT_ACTIVE", "PROJECT_NOT_OPEN", "UNAUTHORIZED", "CONFIG_CONFLICT", "REQUEST_ID_REUSED"],
  }),
  "worktree.list": returns<WorktreeInfo[]>()({
    params: z.strictObject({ projectId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "skill.policies": returns<SkillPolicies>()({ params: z.strictObject({ projectId }), errors: ["PROJECT_NOT_OPEN"] }),
  "skill.policy": returns<SkillPolicies>()({
    params: skillPolicyChangeSchema.extend({ projectId, requestId: z.uuid() }),
    errors: ["PROJECT_NOT_OPEN", "CONFIG_CONFLICT", "REQUEST_ID_REUSED"],
  }),
  "skill.copy": returns<SkillCopyReceipt>()({
    params: skillCopySchema.extend({ projectId, requestId: z.uuid() }),
    errors: ["PROJECT_NOT_OPEN", "UNAUTHORIZED", "CONFIG_CONFLICT", "REQUEST_ID_REUSED"],
  }),
  "skill.pins": returns<RecordedSkillPin[]>()({
    params: z.strictObject({ projectId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "skill.pin": returns<RecordedSkillPin>()({
    params: skillPinChangeSchema.extend({ projectId, requestId: requiredText("requestId").pipe(z.string().max(160)) }),
    errors: ["PROJECT_NOT_OPEN", "CONFIG_CONFLICT", "REQUEST_ID_REUSED"],
  }),
  "skill.library": returns<SkillLibraryReply>()({
    localOnly: "Local only",
    params: z.strictObject({ projectId, command: skillLibraryCommand }),
    errors: ["PROJECT_NOT_OPEN", "UNAUTHORIZED", "INVALID_REQUEST", "CONFIG_CONFLICT"],
  }),
  "skill.list": returns<SkillCatalog>()({
    params: z.strictObject({ projectId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** At most 500 entries. The host refuses a path that leads out of the project, also through a link. */
  "workspace.files.list": returns<{ files: WorkspaceFileEntry[] }>()({
    params: z.object({
      projectId,
      /** Empty means the project folder. */
      dir: optional(text("dir")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "workspace.files.read": returns<WorkspaceFileContent>()({
    params: z.object({ projectId, path: requiredText("File path") }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "workspace.git.status": returns<WorkspaceGitStatus>()({
    params: z.object({ projectId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "workspace.diff.turn": returns<WorkspaceDiffResult>()({
    params: z.object({
      projectId,
      /** Empty means all files. */
      path: optional(text("path")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Starts the shell of the user. */
  "terminal.open": returns<TerminalSessionInfo>()({
    params: z.object({
      projectId,
      /** An existing folder inside the project, also through a link. A relative path counts from there; empty means it. */
      cwd: optional(text("cwd")),
      cols: optional(z.number({ error: "cols must be a number" })),
      rows: optional(z.number({ error: "rows must be a number" })),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "terminal.list": returns<{ terminals: TerminalSessionInfo[] }>()({
    params: z.object({ projectId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Called for every key. */
  "terminal.input": returns<{ accepted: boolean }>()({
    params: z.object({ projectId, terminalId, data: text("data") }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** The answer has the size that the terminal got: the host keeps it inside its limits. */
  "terminal.resize": returns<{ resized: boolean; cols: number; rows: number }>()({
    params: z.object({
      projectId,
      terminalId,
      cols: optional(numeric("cols")),
      rows: optional(numeric("rows")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "terminal.close": returns<{ closed: boolean }>()({
    params: z.object({ projectId, terminalId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** The size and the generation are only there for one terminal. */
  "terminal.subscribe": returns<
    { streamId: string } & Pick<TerminalReplay, "buffer" | "seq"> & Partial<TerminalReplay>
  >()({
    params: z.object({
      projectId,
      /** Empty means all terminals of the project, from now on. */
      terminalId: optional(text("terminalId")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "terminal.unsubscribe": unsubscribe,
};
