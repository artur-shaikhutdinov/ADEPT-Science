import { z } from "zod";
import { ServiceError } from "./failures.ts";
import { sha256Schema } from "./primitives.ts";

// --- V-06.2 OS Keychain, HostConfig, Permission Policies & Diagnostics ---

export const ENV_REF_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** The message never repeats the input: it may be a secret that was entered in place of the name. */
export function validateEnvRef(envRef: unknown): string {
  if (typeof envRef !== "string" || !ENV_REF_RE.test(envRef)) {
    throw new ServiceError(
      "INVALID_REQUEST",
      "envRef must be the name of an environment variable: 1-128 letters, digits and underscores, not starting with a digit",
    );
  }
  return envRef;
}

export type KeychainBackendKind =
  "windows-credman" | "macos-keychain" | "linux-secret-service" | "memory-test" | "none";

export type AuthSourceKind = "keychain" | "env" | "vendor-cli" | "none";

export type KeychainRefStatus = {
  envRef: string;
  inKeychain: boolean;
  inEnv: boolean;
  activeSource: AuthSourceKind;
  assignedProfiles: string[];
};

export type KeychainStatus = {
  available: boolean;
  backend: KeychainBackendKind;
  reason?: string;
  refs: KeychainRefStatus[];
};

export const profileCredentialGrantSchema = z.object({
  envRefs: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)).default([]),
  /** Null when the program was not checked, as in an older version for one over 64 MB. Such a grant gives no key. */
  executableDigest: sha256Schema.nullable().default(null),
  /** Null in a grant from before the arguments counted. Such a grant gives no key: nobody knows what was approved. */
  argumentsDigest: sha256Schema.nullable().default(null),
  grantedAt: z.string().max(128),
});

export type ProfileCredentialGrant = z.infer<typeof profileCredentialGrantSchema>;

/**
 * Why a custom agent does not get its keys: they were not approved, it names a key that was not approved, its program or
 * its arguments are others than the approved ones, or the approval does not say for which program or arguments it was.
 * With "executable-unchecked" no approval helps: the program is missing, cannot be read or is too big for a digest.
 */
export type CredentialGrantProblem =
  "missing" | "keys" | "executable" | "executable-unknown" | "executable-unchecked" | "arguments" | "arguments-unknown";

/** What the host says about the keys of a custom agent. An approval gives the two digests back as they are here. */
export type CredentialGrantCheck = {
  /** Null when the agent gets its keys. */
  problem: CredentialGrantProblem | null;
  /** What is started with the keys, to show it to the user who approves it. */
  executable: string;
  arguments: string[];
  executableDigest: string | null;
  argumentsDigest: string;
};
