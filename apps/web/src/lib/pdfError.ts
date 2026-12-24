import type { Translate } from "../i18n/index.ts";

/** The message for a PDF that cannot be opened. pdf.js reports a missing password with its own English text. */
export function pdfError(t: Translate, error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.name === "PasswordException" ? t("paper.pdfPassword") : error.message;
}
