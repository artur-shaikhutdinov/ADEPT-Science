import { z } from "zod";

const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const leanTarget = z.strictObject({
  attemptId: z.string().min(1).max(160),
  artifactId: z.string().min(1).max(160),
  sourceDigest: hash,
});
export const leanCheckSchema = leanTarget.extend({
  theorem: z.string().min(1).max(256),
  policy: z.literal("lean-core-v1"),
  version: z.literal("4.37.1"),
  executableSha256: hash,
  status: z.enum(["verified", "blocked", "unchecked"]),
  reportDigest: hash,
  signature: hash,
});
export type LeanTarget = z.infer<typeof leanTarget>;
export type LeanCheck = z.infer<typeof leanCheckSchema>;
export type LeanView = {
  status: LeanCheck["status"];
  exitCode: number | null;
  elapsedMs: number;
  axioms: string[];
  usesNativeDecide: boolean;
  diagnostic: string;
  reportDigest: string;
};
