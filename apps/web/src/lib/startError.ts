import type { CredentialGrantProblem, UnsafeStart } from "../../../../packages/contracts/src/browser.ts";
import type { MessageKey, Translate } from "../i18n/index.ts";
import { ClientRpcError } from "../transport/client.ts";

/** Why a custom agent does not get its keys. */
export const grantProblemKey: Record<CredentialGrantProblem, MessageKey> = {
  missing: "settings.grantMissing",
  keys: "settings.grantKeysChanged",
  executable: "settings.grantDigestMismatch",
  "executable-unknown": "settings.grantProgramUnknown",
  "executable-unchecked": "settings.grantProgramUnchecked",
  arguments: "settings.grantArgumentsChanged",
  "arguments-unknown": "settings.grantArgumentsUnknown",
};

/** The message for an agent that was asked. The host writes its errors in English; these the user can mend. */
export function startError(t: Translate, error: unknown): string {
  const details = error instanceof ClientRpcError ? error.failure.details : undefined;
  const unsafe = (details as { unsafeStart?: UnsafeStart } | null | undefined)?.unsafeStart;
  const params = { file: unsafe?.executable ?? "", character: unsafe?.character ?? "" };
  if (unsafe?.reason === "argument") return t("center.unsafeStartArgument", params);
  if (unsafe?.reason === "path") return t("center.unsafeStartPath", params);
  if (unsafe?.reason === "length") return t("center.unsafeStartLength", params);
  const grant = details as { grantProblem?: CredentialGrantProblem; profileId?: string } | null | undefined;
  const problem = grant?.grantProblem && grantProblemKey[grant.grantProblem];
  if (problem) {
    const text = grant.grantProblem === "executable-unchecked" ? "center.grantImpossible" : "center.grantNeeded";
    return t(text, { agent: grant.profileId ?? "", reason: t(problem) });
  }
  return (error as Error).message;
}
