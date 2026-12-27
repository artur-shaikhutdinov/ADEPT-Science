import React from "react";
import type { Locale } from "../i18n/index.ts";
import { readSaved } from "../lib/readSaved.ts";

export type Preferences = ReturnType<typeof usePreferences>;

/** The languages and the theme of this window. `localeChanged` tells the host. */
export function usePreferences(localeChanged: (locale: Locale) => void) {
  const [locale, setLocaleState] = React.useState<Locale>(() => readSaved("adept.locale", "en"));
  const [agentLang, setAgentLangState] = React.useState<Locale>(() => readSaved("adept.agentLang", "en"));
  const [manuscriptLang, setManuscriptLangState] = React.useState<Locale>(() =>
    readSaved("adept.manuscriptLang", "en"),
  );
  const [theme, setThemeState] = React.useState<"dark" | "light">(() => readSaved("adept.theme", "dark"));

  React.useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  React.useEffect(() => {
    document.documentElement.dataset.theme = theme;
    void window.adeptDesktop?.setTitleBarTheme?.(theme);
    try {
      window.localStorage.setItem("adept.theme", theme);
    } catch {
      // The choice holds until the window is closed.
    }
  }, [theme]);

  return {
    locale,
    setLocale: (loc: Locale) => {
      setLocaleState(loc);
      localeChanged(loc);
      try {
        window.localStorage.setItem("adept.locale", loc);
      } catch {
        // The choice holds until the window is closed.
      }
    },
    agentLang,
    setAgentLang: (loc: Locale) => {
      setAgentLangState(loc);
      try {
        window.localStorage.setItem("adept.agentLang", loc);
      } catch {
        // The choice holds until the window is closed.
      }
    },
    manuscriptLang,
    setManuscriptLang: (loc: Locale) => {
      setManuscriptLangState(loc);
      try {
        window.localStorage.setItem("adept.manuscriptLang", loc);
      } catch {
        // The choice holds until the window is closed.
      }
    },
    theme,
    toggleTheme: () => setThemeState(th => (th === "dark" ? "light" : "dark")),
  };
}
