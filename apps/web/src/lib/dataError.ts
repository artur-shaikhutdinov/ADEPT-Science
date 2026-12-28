import type { FileProblem } from "../../../../packages/contracts/src/browser.ts";
import type { Translate } from "../i18n/index.ts";
import { ClientRpcError } from "../transport/client.ts";
import { errorText, failureText } from "./errorText.ts";

/** The message for a dataset or a table that has failed. The host writes its errors in English; these the user can mend. */
export function dataError(t: Translate, error: unknown): string {
  const failure = error instanceof ClientRpcError ? error.failure : undefined;
  const { fileProblem, file = "" } = (failure?.details ?? {}) as Partial<FileProblem>;
  if (fileProblem === "exists") return t("data.exportFileExists", { file });
  if (fileProblem === "contents") return t("data.relinkOtherFile");
  return errorText(t, error);
}

/** The same for an import. The host refuses a file that it cannot read, or that is no table, as a request that is wrong. */
export function importError(t: Translate, error: unknown): string {
  const failure = error instanceof ClientRpcError && error.failure;
  if (!failure || failure.code !== "INVALID_REQUEST" || failure.details) return dataError(t, error);
  return failureText(t, failure, t("data.notImported"));
}
