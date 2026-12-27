import { z } from "zod";
import {
  validateEnvRef,
  type HostConfig,
  type HostConfigPatch,
  type HostConfigSubscribeResult,
  type KeychainStatus,
} from "../browser.ts";
import { returns, optional, text, checkedBy } from "./shared.ts";

/** Never repeats what was sent: it may be a secret in the wrong field. */
const envRef = checkedBy(validateEnvRef);
const noSecret = "Secret value must be non-empty";

export type KeychainSetResult = { saved: true; envRef: string; status: KeychainStatus };

export type KeychainDeleteResult = {
  deleted: boolean;
  envRef: string;
  /** The key is also an environment variable of the host, which counts from now on. */
  fallbackWarning: string | null;
  status: KeychainStatus;
};

export const settingsMethods = {
  "host.config.get": returns<HostConfig>()({ params: z.object({}), errors: [] }),
  /** Without a `patch` its fields may also come flat, beside each other; the types only offer `patch`. */
  "host.config.update": returns<HostConfig>()({
    params: z.object({
      /**
       * Its fields are not checked here. The host checks them together with the saved settings, and only after the question
       * who may change them: a WebSocket client that raises the ceiling or approves keys gets UNAUTHORIZED, whatever else
       * is wrong in the patch.
       */
      patch: z.custom<HostConfigPatch>(value => typeof value === "object" && value !== null && !Array.isArray(value), {
        error: "patch must be an object",
      }),
      /** The revision that the user saw: another one is a CONFIG_CONFLICT. Without one nothing is compared. */
      expectedRevision: optional(z.number({ error: "expectedRevision must be a number" })),
    }),
    normalize: fields => ({ ...fields, patch: fields.patch === undefined ? fields : fields.patch }),
    errors: ["CONFIG_CONFLICT", "SANDBOX_DENIED"],
  }),
  /** Takes over what an older window kept in its browser storage, once. */
  "host.config.migrateLocalStorage": returns<{ migrated: boolean; config: HostConfig }>()({
    params: z.object({
      /** Blank counts as left out. */
      reviewerHarness: optional(text("reviewerHarness")),
      /** Null or blank removes the pin; left out keeps it. */
      reviewerModelPin: optional(text("reviewerModelPin")),
      /** A language that the host does not know is not taken over. `languages` counts more than these three. */
      uiLang: optional(text("uiLang")),
      agentLang: optional(text("agentLang")),
      manuscriptLang: optional(text("manuscriptLang")),
      languages: optional(
        z.object(
          {
            ui: optional(text("languages.ui")),
            agent: optional(text("languages.agent")),
            manuscript: optional(text("languages.manuscript")),
          },
          { error: "languages must be an object" },
        ),
      ),
    }),
    errors: [],
  }),
  /** The events of the answer's stream come after it. */
  "host.config.subscribe": returns<HostConfigSubscribeResult>()({ params: z.object({}), errors: [] }),
  "host.config.unsubscribe": returns<{ unsubscribed: boolean }>()({
    /** Without a stream, or with an unknown one, nothing ends. */
    params: z.object({ streamId: optional(text("streamId")) }),
    errors: [],
  }),
  /** Which keys are stored and which agents use them, never their values. */
  "keychain.status": returns<KeychainStatus>()({ params: z.object({}), errors: [] }),
  "keychain.setLocal": returns<KeychainSetResult>()({
    localOnly: "Secret values cannot be written over WebSocket; use the desktop app or 'adept secret set <ENV_REF>'",
    params: z.object({
      envRef,
      value: z.string({ error: noSecret }).refine(value => value.trim().length > 0, { error: noSecret }),
    }),
    errors: ["KEYCHAIN_UNAVAILABLE"],
  }),
  "keychain.deleteLocal": returns<KeychainDeleteResult>()({
    localOnly: "Secrets cannot be deleted over WebSocket; use the desktop app or 'adept secret delete <ENV_REF>'",
    params: z.object({ envRef }),
    errors: ["KEYCHAIN_UNAVAILABLE"],
  }),
};
