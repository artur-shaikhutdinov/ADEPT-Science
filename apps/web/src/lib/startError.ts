import type { UnsafeStart } from "../../../../packages/contracts/src/browser.ts";
import type { Translate } from "../i18n/index.ts";
import { ClientRpcError } from "../transport/client.ts";

/** The message for an agent that was asked. The host writes its errors in English; this one the user can mend. */
export function startError(t: Translate, error: unknown): string {
  const details = error instanceof ClientRpcError ? error.failure.details : undefined;
  const unsafe = (details as { unsafeStart?: UnsafeStart } | null | undefined)?.unsafeStart;
  const params = { file: unsafe?.executable ?? "", character: unsafe?.character ?? "" };
  if (unsafe?.reason === "argument") return t("center.unsafeStartArgument", params);
  if (unsafe?.reason === "path") return t("center.unsafeStartPath", params);
  if (unsafe?.reason === "length") return t("center.unsafeStartLength", params);
  return (error as Error).message;
}
