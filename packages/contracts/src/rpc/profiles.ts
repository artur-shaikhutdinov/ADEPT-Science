import { z } from "zod";
import {
  validateCustomAcpProfile,
  type ConformanceSuiteReport,
  type CustomAcpProfileInput,
  type HarnessDiagnosticRecord,
  type HarnessModelsResult,
  type HarnessProbeResult,
  type HarnessProfile,
  type TurnOutcome,
} from "../browser.ts";
import { returns, optional, text, checkedBy, projectId, profileId } from "./shared.ts";

export type HarnessLiveProbeResult = {
  /** The real agent has answered. A conformance run never says so. */
  verified: boolean;
  outcome: TurnOutcome;
  resolvedModel: string | null;
  modelSelectionVerified: boolean;
  /** Null when nothing was recorded: the agent was removed or replaced meanwhile, or the host stops. */
  diagnostic: HarnessDiagnosticRecord | null;
};

export const profilesMethods = {
  "harness.catalog.list": returns<{ profiles: HarnessProfile[] }>()({ params: z.object({}), errors: [] }),
  /** The fields of the profile may also come flat, beside each other; the types only offer `profile`. */
  "harness.profile.register": returns<HarnessProfile>()({
    params: z.object({ profile: checkedBy<HarnessProfile, CustomAcpProfileInput>(validateCustomAcpProfile) }),
    normalize: fields => ({ ...fields, profile: fields.profile ?? fields }),
    errors: [],
  }),
  "harness.profile.remove": returns<{ removed: boolean }>()({ params: z.object({ profileId }), errors: [] }),
  /**
   * Ends the approval of the keys of an agent; false when there was none. It only takes away, so every client may call it.
   * Giving an approval is `host.config.update`, only for a client on this computer.
   */
  "harness.profile.revokeGrant": returns<{ revoked: boolean }>()({ params: z.object({ profileId }), errors: [] }),
  /** One result for `profileId`, `results` of all agents without it. */
  "harness.profile.probe": returns<HarnessProbeResult | { results: HarnessProbeResult[] }>()({
    params: z.object({
      /** Empty means all. */
      profileId: optional(text("profileId")),
      /** False: does not start the agent to ask for its version. */
      checkVersion: optional(z.boolean({ error: "checkVersion must be a boolean" })),
    }),
    errors: ["HARNESS_UNAVAILABLE"],
  }),
  /** The last checks of every agent, null for one that was never checked. */
  "harness.diagnostics.list": returns<{ diagnostics: Record<string, HarnessDiagnosticRecord | null> }>()({
    params: z.object({}),
    errors: [],
  }),
  /** Tests the protocol, by default with a mock agent. Only `harness.live.probe` asks the real one. */
  "harness.conformance.run": returns<{ report: ConformanceSuiteReport; diagnostic: HarnessDiagnosticRecord }>()({
    params: z.object({
      profileId,
      /** Not for a built-in agent: that one is never started here. */
      useProfileExecutable: optional(z.boolean({ error: "useProfileExecutable must be a boolean" })),
      /** At most 60 s. Below 1 s it counts as left out: 30 s. */
      timeoutMs: optional(z.number({ error: "timeoutMs must be a number" })),
    }),
    errors: ["HARNESS_UNAVAILABLE"],
  }),
  "harness.live.probe": returns<HarnessLiveProbeResult>()({
    params: z.object({
      projectId,
      profileId,
      /** Blank means the default of the agent. */
      model: optional(text("model")),
    }),
    errors: ["PROJECT_NOT_OPEN", "HARNESS_UNAVAILABLE", "APPROVAL_REQUIRED", "RECOVERY_REQUIRED"],
  }),
  "harness.models.resetHealth": returns<{ reset: true; profileId: string }>()({
    params: z.object({ profileId: profileId.min(1, { error: "profileId is required" }) }),
    errors: [],
  }),
  /** The models of one agent, or without `profileId` the kept models of all. */
  "harness.models.list": returns<HarnessModelsResult | { byProfile: Record<string, HarnessModelsResult> }>()({
    params: z.object({
      /** Empty means all. */
      profileId: optional(text("profileId")),
      /** Asks the agent also when its models are kept. */
      refresh: optional(z.boolean({ error: "refresh must be a boolean" })),
      timeoutMs: optional(z.number({ error: "timeoutMs must be a number" })),
    }),
    errors: ["HARNESS_UNAVAILABLE"],
  }),
};
