import { z } from "zod";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { math } from "micromark-extension-math";
import { mathFromMarkdown } from "mdast-util-math";

export function manuscriptTree(source: string) {
  return fromMarkdown(source, {
    extensions: [gfmTable(), math()],
    mdastExtensions: [gfmTableFromMarkdown(), mathFromMarkdown()],
  });
}
/** The mdast fields that the tree walkers below read. A parsed tree gives every node a position with offsets. */
type MdNode = {
  type: string;
  value?: string;
  depth?: number;
  children?: MdNode[];
  position: { start: { offset: number }; end: { offset: number } };
};
export function displayFormula(source: string, node: { type: string; position?: { start: { offset?: number } } }) {
  return node.type === "math" || source.startsWith("$$", node.position?.start.offset);
}
export const logical = z.string().regex(/^[\p{L}\p{N}_.-]{1,80}$/u);
export const templates = [
  "article",
  "report",
  "ieee",
  "conference",
  "aps",
  "preprint",
  "springer",
  "elsevier",
] as const;
export const templateNames = {
  article: "ADEPT Article",
  report: "ADEPT Research Report",
  ieee: "IEEE Journal",
  conference: "IEEE Conference",
  aps: "REVTeX APS",
  preprint: "REVTeX Preprint",
  springer: "Springer Nature · sn-jnl",
  elsevier: "Elsevier · elsarticle",
};
export const documentInput = z.strictObject({
  title: z.string().trim().min(1).max(300),
  authors: z.string().max(1000).default(""),
  language: z.enum(["en", "ru"]).default("en"),
  template: z.enum(templates).default("article"),
  text: z.string().max(2000000),
});
export type ManuscriptDocument = z.infer<typeof documentInput>;
export const sourceInput = z.strictObject({
  citeKey: logical,
  title: z.string().min(1),
  authors: z.string().default(""),
  year: z.string().default(""),
  journal: z.string().default(""),
  doi: z.string().default(""),
  url: z.string().default(""),
  arxiv: z.string().default(""),
  original: z.string().default(""),
  resolvedBibTeX: z.string().optional(),
});
export type CitationRecord = z.infer<typeof sourceInput>;
export const bindingInput = z.strictObject({
  key: logical,
  attemptId: z.string().min(1),
  artifactId: z.string().min(1),
  digits: z.number().int().min(0).max(16).optional(),
  metric: z.string().optional(),
});
export type ManuscriptBinding = z.infer<typeof bindingInput> & {
  bindingId: string;
  artifactDigest: string;
  manifestDigest: string;
  semanticId: string;
  kind: string;
  value: string;
  reviewEventId?: string;
  historical?: string;
  inputRevision: string;
};
// The page of a citation. The stored form is "p. 5", or "pp. 5–7" (en dash) for a range. Older versions stored the page in
// the language of the interface ("с. 5", with the Cyrillic letter). Only these exact forms mean a page: any other
// place in a source, also a hand-written "p.5" or "pp. 5-7", stays as it is.
const PAGE_LOCATOR = /^(?:pp?|\u0441)\. ([1-9]\d*)(\u2013[1-9]\d*)?$/;
export function formatLocator(locator: string, language: "en" | "ru") {
  const page = PAGE_LOCATOR.exec(locator);
  if (!page || (!page[2] && locator.startsWith("pp"))) return locator;
  return (language === "ru" ? "\u0441. " : page[2] ? "pp. " : "p. ") + page[1] + (page[2] ?? "");
}
/** The form to store and to compare. It is the English one, so a stored locator reads well outside the app too. */
export const canonicalLocator = (locator: string) => formatLocator(locator, "en");
/** A citation token as text, with its page in `language`. */
export function formatCitation({ raw, locator }: { raw: string; locator: string }, language: "en" | "ru") {
  const at = locator ? raw.lastIndexOf(locator) : -1;
  return at < 0 ? raw : raw.slice(0, at) + formatLocator(locator, language) + raw.slice(at + locator.length);
}
export type ManuscriptIssue = { code: string; at: number; label: string };
export function scan(text: string, tree = manuscriptTree(text)) {
  const ignore: [number, number][] = [];
  function walk(n: MdNode) {
    if (["inlineCode", "code"].includes(n.type)) ignore.push([n.position.start.offset, n.position.end.offset]);
    else n.children?.forEach(walk);
  }
  walk(tree as MdNode);
  const re =
    /\{\{([\w-]+):([^{}\n]+)\}\}|\[@([\p{L}\p{N}_.-]+)(?:,\s*([^\]\n]+))?\]|\b(?:TODO|TBD|FIXME|XXX|NaN)\b|\?\?\?|[+\-−]?(?:\d+(?:[.,]\d+)?|[.,]\d+)(?:[eE][+\-−]?\d+)?%?/gu;
  return Array.from(text.matchAll(re))
    .filter(m => !ignore.some(([a, b]) => m.index >= a && m.index < b))
    .map(m => ({
      at: m.index,
      raw: m[0],
      type: m[1] || (m[3] ? "cite" : /\d/.test(m[0]) ? "number" : "placeholder"),
      key: m[2] || m[3] || m[0],
      locator: m[4]?.trim() || "",
    }));
}

// Only a unique label at the end of a display formula owns a number.
// Heading text, code examples and inline mathematics cannot create targets.
export function equationLabels(source: string, tokens: ReturnType<typeof scan>, tree = manuscriptTree(source)) {
  const positions = new Set<number>();
  const labels = new Map<string, number>();
  if (!tokens.some(t => t.type === "equation")) return labels;
  function visit(node: MdNode) {
    if ((node.type === "math" || node.type === "inlineMath") && displayFormula(source, node)) {
      const start = node.position.start.offset;
      const raw = source.slice(start, node.position.end.offset);
      const match = /\{\{equation:([^{}\n]+)\}\}\s*\${2,}\s*$/u.exec(raw);
      if (match && logical.safeParse(match[1]).success && node.value!.trim() !== match[0].split("}}")[0] + "}}")
        positions.add(start + match.index);
    }
    node.children?.forEach(visit);
  }
  visit(tree as MdNode);
  let order = 0;
  for (const t of tokens)
    if (t.type === "equation") {
      if (labels.has(t.key) || !positions.has(t.at)) labels.set(t.key, 0);
      else labels.set(t.key, ++order);
    }
  return labels;
}

// Resolve tokens by source offset so a literal code example stays literal.
// With `language`, the pages of citations are shown in it as in an export, also in text that the host has not seen yet.
export function previewSource(
  text: string,
  resolved: ReadonlyArray<{ raw: string; value: string }>,
  tokens?: ReturnType<typeof scan>,
  language?: "en" | "ru",
) {
  const values = new Map(resolved.filter(t => t.value !== t.raw).map(t => [t.raw, t.value]));
  const current = tokens ?? scan(text);
  if (current.some(t => t.type === "equation" || t.type === "eqref")) {
    const labels = equationLabels(text, current);
    for (const t of current)
      if (t.type === "equation" || t.type === "eqref") {
        const number = labels.get(t.key);
        values.set(t.raw, !number ? t.raw : t.type === "equation" ? "\\tag{" + number + "}" : "(" + number + ")");
      }
  }
  if (language) for (const t of current) if (t.type === "cite") values.set(t.raw, formatCitation(t, language));
  if (!values.size) return text;
  const parts: string[] = [];
  let from = 0;
  for (const t of current) {
    const value = values.get(t.raw);
    if (value === undefined) continue;
    parts.push(text.slice(from, t.at), value);
    from = t.at + t.raw.length;
  }
  return parts.join("") + text.slice(from);
}

export function manuscriptOutline(text: string) {
  const tree = manuscriptTree(text);
  const tokens = scan(text, tree);
  let words = 0,
    tables = 0;
  const headings: { at: number; depth: number; label: string }[] = [];
  function read(node: MdNode): string {
    if (node.type === "table") tables++;
    if (node.type === "text")
      words +=
        node.value!.replace(/\{\{[^{}\n]+\}\}|\[@[^\]\n]+\]/gu, " ").match(/[\p{L}][\p{L}\p{M}\p{N}'’-]*/gu)?.length ??
        0;
    if (node.type === "heading") {
      const label = node.children!.map(read).join("");
      headings.push({ at: node.position.start.offset, depth: node.depth!, label });
      return label;
    }
    if (node.children) return node.children.map(read).join("");
    return node.value ?? "";
  }
  read(tree as MdNode);
  const count = (kind: string) => tokens.filter(t => t.type === kind).length;
  return {
    tokens,
    headings,
    words,
    tables: tables + count("table"),
    figures: count("figure"),
    citations: count("cite"),
  };
}
