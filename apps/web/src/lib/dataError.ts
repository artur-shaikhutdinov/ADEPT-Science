import type { FileProblem } from "../../../../packages/contracts/src/browser.ts";
import type { Translate } from "../i18n/index.ts";
import { ClientRpcError } from "../transport/client.ts";

/** The message for a dataset or a table that has failed. The host writes its errors in English; these the user can mend. */
export function dataError(t: Translate, error: unknown): string {
  const failure = error instanceof ClientRpcError ? error.failure : undefined;
  const { fileProblem, file = "" } = (failure?.details ?? {}) as Partial<FileProblem>;
  if (fileProblem === "exists") return t("data.exportFileExists", { file });
  if (fileProblem === "contents") return t("data.relinkOtherFile");
  if (failure?.code === "EXTERNAL_DATA_MISSING") return t("data.externalMissing");
  return error instanceof Error ? error.message : String(error);
}
