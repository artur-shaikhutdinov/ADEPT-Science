// UX-10 (#81): counts strings that bypass the i18n catalog, per file, for the ratchet in web-i18n.test.ts.
import fs from "node:fs";
import path from "node:path";

export type InlineLocaleCounts = { localeTernary: number; ruTernary: number; inlinePair: number; cyrillic: number };

const KINDS = ["localeTernary", "ruTernary", "inlinePair", "cyrillic"] as const;
export const INLINE_LOCALE_KINDS: readonly (keyof InlineLocaleCounts)[] = KINDS;

/** The source with comments removed (a // after a quote or a colon, as in a URL, is kept). */
function stripComments(src: string): string {
  return src.replace(/\/\*[^]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/**
 * Inline-locale sites in one source text. Patterns may span lines once Prettier breaks a ternary, so they run over
 * the whole text. className toggles (`className={locale === "ru" ? "active" : ""}`) are not text and are not counted.
 */
export function countInlineLocale(raw: string): InlineLocaleCounts {
  const src = stripComments(raw);
  const count = (text: string, re: RegExp) => (text.match(re) ?? []).length;
  const noClassName = src.replace(/className=\{[^}]*\}/g, "");
  return {
    // locale === "ru" ? … / locale !== "en" ? … : any branch, including a hardcoded map (`? scientific[kind] : …`) and
    // the remaining (key, en) helpers, which the baseline lists.
    localeTernary: count(noClassName, /locale\s*[!=]==?\s*["'`](ru|en)["'`]\s*\?(?![?.])/g),
    // ru ? "…" : "…" with a boolean flag: ru, isRu, props.ru, isRussian.
    ruTernary: count(noClassName, /(?<![\w$])(?:is)?[Rr]u(?:ssian)?\s*\?(?![?.])/g),
    // t("рус", "eng"): a two-argument inline pair instead of a catalog key.
    inlinePair: count(src, /(?<![\w.$])t\(\s*(["'`])(?:(?!\1)[^\\]|\\.)*\1\s*,\s*["'`]/g),
    // Any Russian text outside the catalogs: string literals and JSX text with Cyrillic letters. This catches the
    // forms the patterns above miss: maps (`{ ru: "Да", en: "Yes" }[locale]`), other flags, JSX branches.
    cyrillic:
      count(src, /(["'`])(?:(?!\1)[^\\\n]|\\.)*[\u0400-\u04FF](?:(?!\1)[^\\\n]|\\.)*\1/g) +
      count(src.replace(/(["'`])(?:(?!\1)[^\\\n]|\\.)*\1/g, '""'), />[^<>{}]*[\u0400-\u04FF][^<>{}]*</g),
  };
}

/** Non-zero counts for every .ts/.tsx file under apps/web/src, keyed by path relative to it (forward slashes). */
export function inlineLocaleByFile(root: string): Record<string, InlineLocaleCounts> {
  const out: Record<string, InlineLocaleCounts> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) {
        const c = countInlineLocale(fs.readFileSync(full, "utf8").replace(/\r\n/g, "\n"));
        if (c.localeTernary || c.ruTernary || c.inlinePair)
          out[path.relative(root, full).split(path.sep).join("/")] = c;
      }
    }
  };
  walk(root);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

if (import.meta.main) {
  console.log(JSON.stringify(inlineLocaleByFile(path.join(import.meta.dirname, "../apps/web/src")), null, 2));
}
