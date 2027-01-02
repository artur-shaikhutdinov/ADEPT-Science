import { z } from "zod";
import { sha256Schema } from "./primitives.ts";

export const skillIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/);
export const skillLibraryCommand = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("preview"),
    id: skillIdSchema,
    remote: z.string().min(1).max(2048),
    allowCopy: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("activate"), reviewDigest: sha256Schema }),
]);
export type SkillLibraryCommand = z.infer<typeof skillLibraryCommand>;
export type SkillLibraryReply =
  | { kind: "activated"; commit: string }
  | { kind: "cancelled" }
  | {
      kind: "preview";
      reviewDigest: string;
      commit: string;
      previousCommit?: string;
      previousCopy?: boolean;
      changes: {
        skillId: string;
        change: string;
        addedPermissions: string[];
        removedPermissions: string[];
        addedFiles: string[];
        removedFiles: string[];
        modifiedFiles: string[];
      }[];
      skills: SkillRevision[];
    };
const items = z.array(z.string().trim().min(1).max(128)).max(64);
export const skillManifestSchema = z.strictObject({
  schema: z.literal(1),
  skillId: skillIdSchema,
  version: z
    .string()
    .regex(/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/)
    .max(64),
  title: z.string().trim().min(1).max(160),
  inputs: items,
  outputs: items,
  dependencies: items,
  permissions: z.array(z.enum(["read-inputs", "write-outputs", "run-python", "run-lean", "run-julia", "run-r"])).max(6),
  distribution: z.enum(["reference", "copy-permitted"]).default("reference"),
});
export type SkillManifest = z.infer<typeof skillManifestSchema>;
export const skillPinSchema = z.strictObject({
  sourceId: z.string().min(1).max(160),
  skillId: skillIdSchema,
  version: skillManifestSchema.shape.version,
  digest: sha256Schema,
});
export type SkillPin = z.infer<typeof skillPinSchema>;
export const skillPinChangeSchema = z.strictObject({
  pin: skillPinSchema.extend({
    sourceId: z
      .string()
      .regex(/^(?:project|builtin|personal|git:[a-z0-9][a-z0-9_-]{0,79}@[a-f0-9]{40}|group:[a-z0-9][a-z0-9_-]{0,79})$/),
  }),
  expectedEventId: z.uuid().nullable(),
});
export type SkillPinChange = z.infer<typeof skillPinChangeSchema>;
export type RecordedSkillPin = { pin: SkillPin; eventId: string; seq: number };
export const unitSkillInputSchema = z.strictObject({
  value: z.number().finite(),
  fromUnit: z.string().trim().min(1).max(80),
  toUnit: z.string().trim().min(1).max(80),
});
export const unitSkillRunSchema = z.strictObject({
  pinEventId: z.uuid(),
  input: unitSkillInputSchema,
  result: z.discriminatedUnion("passed", [
    z.strictObject({
      passed: z.literal(true),
      value: z.number().finite(),
      unit: z.string().max(128),
      dimensionality: z.string().max(256),
    }),
    z.strictObject({ passed: z.literal(false), error: z.string().max(2048) }),
  ]),
});
export type UnitSkillRun = z.infer<typeof unitSkillRunSchema>;
export type UnitSkillReceipt = UnitSkillRun & { eventId: string; seq: number };
export type SkillRevision = SkillPin & {
  libraryAllowsCopy?: boolean;
  manifest: SkillManifest;
  files: { path: string; digest: string; size: number }[];
};
export type SkillCatalog = { skills: SkillRevision[]; issues: { name: string; reason: string }[] };
export const skillPolicyChangeSchema = z.strictObject({
  skillId: skillIdSchema,
  expectedEventId: z.uuid().nullable(),
  priority: z
    .array(skillPinChangeSchema.shape.pin.shape.sourceId)
    .max(19)
    .refine(x => new Set(x).size === x.length),
  mandatoryPinEventId: z.uuid().nullable(),
  allowCopy: z.boolean(),
});
export type SkillPolicyChange = z.infer<typeof skillPolicyChangeSchema>;
export type RecordedSkillPolicy = Omit<SkillPolicyChange, "expectedEventId"> & { eventId: string };
export const skillCopySchema = z.strictObject({
  pinEventId: z.uuid(),
  policyEventId: z.uuid(),
  consent: skillPinChangeSchema.shape.pin,
});
export type SkillCopy = z.infer<typeof skillCopySchema>;
export const skillCopyEventSchema = skillCopySchema.extend({
  files: z
    .array(
      z.strictObject({
        path: z
          .string()
          .min(1)
          .max(240)
          .refine(
            p =>
              !/[\\\x00-\x1f\x7f]/.test(p) &&
              !p.startsWith("/") &&
              p.split("/").every(seg => seg !== "" && seg !== "." && seg !== ".."),
          ),
        digest: sha256Schema,
        size: z.number().int().nonnegative().max(2097152),
      }),
    )
    .min(2)
    .max(2048),
});
export type SkillCopyReceipt = { pinEventId: string; eventId: string; fileCount: number; bytes: number };
export type SkillPolicies = { policies: RecordedSkillPolicy[]; copies: SkillCopyReceipt[] };
