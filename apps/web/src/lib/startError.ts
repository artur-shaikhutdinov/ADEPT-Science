import type { CredentialGrantProblem, UnsafeStart } from "../../../../packages/contracts/src/browser.ts";
import type { MessageKey, Translate } from "../i18n/index.ts";
import { ClientRpcError } from "../transport/client.ts";
import { errorText } from "./errorText.ts";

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

/** What the user can do about a turn that has failed, by the `errorCode` of its result. */
export const TURN_ERROR_HINTS: ReadonlyMap<string | undefined, MessageKey> = new Map([
  ["modelNotFound", "center.modelNotFoundHint"],
  ["APPROVAL_REQUIRED", "center.approvalRequiredHint"],
  // A turn ends with this code only when its agent is switched off. Without a session there is no turn.
  ["HARNESS_UNAVAILABLE", "center.agentDisabledHint"],
  ["TURN_NOT_SENT", "center.turnNotSentHint"],
  ["AGENT_GONE", "center.agentGoneHint"],
]);

/** The message for an agent that was asked. The host writes its errors in English; these the user can mend. */
export function startError(t: Translate, error: unknown): string {
  const details = error instanceof ClientRpcError ? error.failure.details : undefined;
  const unsafe = (details as { unsafeStart?: UnsafeStart } | null | undefined)?.unsafeStart;
  const params = { file: unsafe?.executable ?? "", character: unsafe?.character ?? "" };
  if (unsafe?.reason === "argument") return t("center.unsafeStartArgument", params);
  if (unsafe?.reason === "path") return t("center.unsafeStartPath", params);
  if (unsafe?.reason === "length") return t("center.unsafeStartLength", params);
  if ((details as { disabled?: boolean } | null | undefined)?.disabled) return t("center.agentDisabledHint");
  const grant = details as { grantProblem?: CredentialGrantProblem; profileId?: string } | null | undefined;
  const problem = grant?.grantProblem && grantProblemKey[grant.grantProblem];
  if (problem) {
    const text = grant.grantProblem === "executable-unchecked" ? "center.grantImpossible" : "center.grantNeeded";
    return t(text, { agent: grant.profileId ?? "", reason: t(problem) });
  }
  return errorText(t, error);
}
