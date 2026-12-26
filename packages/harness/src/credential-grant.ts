import { isDeepStrictEqual } from "node:util";
import {
  canonical,
  digest,
  type CredentialGrantCheck,
  type CredentialGrantProblem,
  type HarnessProfile,
  type HostConfig,
} from "../../contracts/src/index.ts";

/** With `node` or `python` as the program only the arguments say what runs. */
const argumentsDigestOf = (profile: HarnessProfile) => digest(canonical(profile.arguments));

/** Whether both start the same command. The list of models starts `nativeBinary` when `executable` is not installed. */
export function sameCommand(a: HarnessProfile, b: HarnessProfile): boolean {
  return isDeepStrictEqual([a.executable, a.nativeBinary, a.arguments], [b.executable, b.nativeBinary, b.arguments]);
}

/** Why the agent does not get these keys, or null when the user has approved them for this program and these arguments. */
function grantProblem(
  profile: HarnessProfile,
  executableDigest: string | null,
  policy: HostConfig,
  envRefs: string[],
): CredentialGrantProblem | null {
  // First, because no approval can help here. Two programs without a digest are not the same one.
  if (!executableDigest) return "executable-unchecked";
  const grant = policy.profileCredentialGrants[profile.id];
  if (!grant) return "missing";
  if (envRefs.some(ref => !grant.envRefs.includes(ref))) return "keys";
  if (!grant.executableDigest) return "executable-unknown";
  if (grant.executableDigest !== executableDigest) return "executable";
  if (!grant.argumentsDigest) return "arguments-unknown";
  return grant.argumentsDigest === argumentsDigestOf(profile) ? null : "arguments";
}

/** The only judge of the approval of a custom agent, for the start of the agent and for what the window shows. */
export function checkCredentialGrant(
  profile: HarnessProfile,
  executableDigest: string | null,
  policy: HostConfig,
  envRefs = profile.envRefs,
): CredentialGrantCheck {
  return {
    problem: grantProblem(profile, executableDigest, policy, envRefs),
    executable: profile.executable,
    arguments: profile.arguments,
    executableDigest,
    argumentsDigest: argumentsDigestOf(profile),
  };
}
