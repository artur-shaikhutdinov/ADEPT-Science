import type { Translate } from "../i18n/index.ts";

/**
 * The message for a table that could not be exported. The export goes through Electron, which passes on only the message
 * of the host, with a text of its own before it.
 */
export function exportErrorText(t: Translate, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const file = /File exists: (.+)$/s.exec(message)?.[1];
  return file ? t("data.exportFileExists", { file }) : message;
}
