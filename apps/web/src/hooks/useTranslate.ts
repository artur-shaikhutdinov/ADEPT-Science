import { useRef } from "react";
import { translate, type Locale, type Translate } from "../i18n/index.ts";

/**
 * A `t` that answers in the current language, also when an effect, a timer or a pending request still holds it from an
 * earlier render. A text that is already in state stays in the language it was made in.
 */
export function useTranslate(locale: Locale): Translate {
  const current = useRef(locale);
  current.current = locale;
  return (key, vars) => translate(current.current, key, vars);
}
