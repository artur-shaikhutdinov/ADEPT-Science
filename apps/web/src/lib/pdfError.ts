import type { Translate } from "../i18n/index.ts";
import { errorText } from "./errorText.ts";

/** The message for a PDF that cannot be opened. pdf.js reports a missing password with its own English text. */
export function pdfError(t: Translate, error: unknown): string {
  return error instanceof Error && error.name === "PasswordException" ? t("paper.pdfPassword") : errorText(t, error);
}
