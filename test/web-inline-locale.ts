// UX-10 (#81): counts strings that bypass the i18n catalog, per file, for the ratchet in web-i18n.test.ts.
import fs from "node:fs";
import path from "node:path";

export type InlineLocaleCounts = { localeTernary: number; ruTernary: number; inlinePair: number };

/** Count of the three inline-locale patterns in one source text. className-only toggles are not text and not counted. */
export function countInlineLocale(src: string): InlineLocaleCounts {
  // Patterns may span lines once Prettier breaks a ternary, so they run over the whole text.
  const count = (text: string, re: RegExp) => (text.match(re) ?? []).length;
  return {
    // locale === "ru" ? "..." : ...  A text literal, not a helper (? key : en) and not a className toggle.
    localeTernary: count(src.replace(/className=\{[^}]*\}/g, ""), /locale\s*===\s*["']ru["']\s*\?\s*["'`]/g),
    // ru ? "..." : "..."   (a boolean `ru` flag)
    ruTernary: count(src, /(?<![\w.$])ru\s*\?(?![?.])/g),
    // t("рус", "eng"): a two-argument inline pair instead of a catalog key
    inlinePair: count(src, /(?<![\w.$])t\(\s*(["'`])(?:(?!\1)[^\\]|\\.)*\1\s*,\s*["'`]/g),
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
