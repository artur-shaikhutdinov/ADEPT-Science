import en from "./en.json";
import ru from "./ru.json";

export type Locale = "en" | "ru";
export type MessageKey = keyof typeof en;
/** The `t` a component gets as a prop: a catalog key and the values of its {placeholders}. */
export type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

export const catalogs: Record<Locale, Record<MessageKey, string>> = { en, ru };

export function translate(locale: Locale, key: MessageKey, vars?: Record<string, string | number>): string {
  const template = catalogs[locale]?.[key] ?? catalogs.en[key] ?? key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ""));
}
