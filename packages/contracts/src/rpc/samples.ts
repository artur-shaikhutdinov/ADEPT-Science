import { z } from "zod";
import { sampleKindSchema, sampleProgressIdSchema, type SampleKind } from "../browser.ts";
import type { ProjectSummary } from "./projects.ts";
import { returns, optional, projectId } from "./shared.ts";

/** Which sample project. Blank means the oscillator. */
const sampleKind = z.custom<SampleKind>().transform((value: unknown, ctx): SampleKind => {
  const kind = typeof value === "string" ? value.trim() || "oscillator" : undefined;
  const parsed = sampleKindSchema.safeParse(kind);
  if (parsed.success) return parsed.data;
  ctx.addIssue({
    code: "custom",
    message: kind === undefined ? "kind must be a string" : "Unsupported sample project kind: " + kind,
  });
  return z.NEVER;
});

/** The oscillator also answers with its state. */
export type SampleOpenResult = { projectId: string; root: string } & Partial<{
  sequence: number;
  summary: ProjectSummary;
  sampleMarker: true;
  /** The project had its runs already. */
  alreadyInitialized: boolean;
}>;

export const samplesMethods = {
  /** Makes the sample if it is not there yet, which can take minutes. */
  "host.sample.open": returns<SampleOpenResult>()({
    params: z.object({
      kind: optional(sampleKind),
      /** The stream ID of the `host.sample.progress` events for this client. Not `optional()`: a null was always refused. */
      progressId: sampleProgressIdSchema.optional(),
      /** Runs the oscillator again. */
      rerun: optional(z.boolean({ error: "rerun must be a boolean" })),
    }),
    errors: [
      "PROJECT_NOT_OPEN",
      "PROJECT_LOCKED",
      "PROJECT_ID_CONFLICT",
      "PROJECT_TOO_NEW",
      "PROJECT_HAS_LINK",
      "ATTEMPT_ACTIVE",
      "ATTEMPT_UNCERTAIN",
      "CORRUPT_STORE",
      "RECOVERY_REQUIRED",
    ],
  }),
  /** Runs the oscillator in a project that is marked as its sample. */
  "project.demo": returns<ProjectSummary>()({
    params: z.object({ projectId }),
    errors: [
      "PROJECT_NOT_OPEN",
      "ATTEMPT_ACTIVE",
      "ATTEMPT_UNCERTAIN",
      "REVIEW_CONFLICT",
      "CORRUPT_STORE",
      "RECOVERY_REQUIRED",
    ],
  }),
};
