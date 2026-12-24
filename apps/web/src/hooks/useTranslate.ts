import { useCallback, useRef } from "react";
import { translate, type Locale, type Translate } from "../i18n/index.ts";

/**
 * A `t` that answers in the current language, also when an effect, a timer or a pending request still holds it from an
 * earlier render. A text that is already in state stays in the language it was made in.
 * The reference never changes, so `t` is safe in a dependency array; a memoized child must get the locale as well.
 */
export function useTranslate(locale: Locale): Translate {
  const current = useRef(locale);
  current.current = locale;
  return useCallback((key, vars) => translate(current.current, key, vars), []);
}
