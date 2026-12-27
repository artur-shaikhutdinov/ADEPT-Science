import * as fs from "node:fs";
import path from "node:path";
import { PRODUCT_NAME } from "./approval-notice.ts";

/**
 * What the user reads if the host did not start. There is no window yet, so the texts of the window are out of reach. No
 * Electron import, so it can be unit-tested under Node.
 */
const TEXTS = {
  en: {
    title: `${PRODUCT_NAME} could not start`,
    text: "The ADEPT host is not running, and the app cannot work without it.",
    folder: "Host folder",
  },
  ru: {
    title: `Не удалось запустить ${PRODUCT_NAME}`,
    text: "Хост ADEPT не запущен, а без него приложение не работает.",
    folder: "Папка хоста",
  },
};

/** The language of the interface. The settings of the host have it; no host reads them here, and this changes nothing. */
function languageIn(hostDir: string): keyof typeof TEXTS {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(hostDir, "host-config.json"), "utf8"));
    return config.languages.ui === "ru" ? "ru" : "en";
  } catch {
    return "en";
  }
}

export function hostFailureText(error: unknown, hostDir: string): { title: string; content: string } {
  const { title, text, folder } = TEXTS[languageIn(hostDir)];
  const reason = error instanceof Error ? error.message : String(error);
  return { title, content: [text, reason, `${folder}: ${hostDir}`].join("\n\n") };
}
