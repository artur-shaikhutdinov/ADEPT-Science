import type { ResearchThread } from "../../../../packages/contracts/src/browser.ts";
import type { Translate } from "../i18n/index.ts";

/** The name of a chat. The one that nobody has named yet is called in the language of the window. */
export const chatTitle = (t: Translate, chat: Pick<ResearchThread, "title" | "titleIsDefault">) =>
  chat.titleIsDefault ? t("threads.firstTitle") : chat.title;
