import type { FileProblem, ImportProblem } from "../../../../packages/contracts/src/browser.ts";
import type { Translate } from "../i18n/index.ts";
import { ClientRpcError } from "../transport/client.ts";
import { errorText, failureText } from "./errorText.ts";

function importProblemText(t: Translate, details: Partial<ImportProblem>): string | null {
  switch (details.importProblem) {
    case "empty_table":
      return t("data.importProblem.emptyTable");
    case "invalid_format":
      return t("data.importProblem.invalidFormat");
    case "invalid_encoding":
      return t("data.importProblem.invalidEncoding");
    case "row_width":
      return details.row != null
        ? t("data.importProblem.rowWidth", { row: details.row })
        : t("data.importProblem.invalidFormat");
    case "invalid_cell":
      return details.row != null && details.column && details.expectedType
        ? t("data.importProblem.invalidCell", {
            row: details.row,
            column: details.column,
            expectedType: details.expectedType,
          })
        : t("data.importProblem.invalidFormat");
    case "line_too_long":
      return t("data.importProblem.lineTooLong");
    case "disk_space":
      return t("data.importProblem.diskSpace");
    case "source_changed":
      return t("data.importProblem.sourceChanged");
    case "revision_conflict":
      return t("data.importProblem.revisionConflict");
    case "local_only":
      return t("data.importProblem.localOnly");
    case "invalid_upload":
      return t("data.importProblem.invalidUpload");
    case "invalid_base64":
      return t("data.importProblem.invalidBase64");
    case "invalid_dataset_id":
      return t("data.importProblem.invalidDatasetId");
    default:
      return null;
  }
}

/** The message for a dataset or a table that has failed. The host writes its errors in English; these the user can mend. */
export function dataError(t: Translate, error: unknown): string {
  const failure = error instanceof ClientRpcError ? error.failure : undefined;
  const details = (failure?.details ?? {}) as Partial<FileProblem & ImportProblem>;
  if (details.fileProblem === "exists") return t("data.exportFileExists", { file: details.file ?? "" });
  if (details.fileProblem === "contents") return t("data.relinkOtherFile");
  const problem = importProblemText(t, details);
  if (problem) return problem;
  return errorText(t, error);
}

/** The same for an import. The host refuses a file that it cannot read, or that is no table, as a request that is wrong. */
export function importError(t: Translate, error: unknown): string {
  const failure = error instanceof ClientRpcError && error.failure;
  if (!failure || failure.code !== "INVALID_REQUEST" || failure.details) return dataError(t, error);
  return failureText(t, failure, t("data.notImported"));
}
