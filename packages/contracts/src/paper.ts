import { z } from "zod";
import { fromMarkdown } from "mdast-util-from-markdown";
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
export type ManuscriptIssue = { code: string; at: number; label: string };
export function scan(text: string) {
  const ignore: [number, number][] = [];
  function walk(n: any) {
    if (["inlineCode", "code"].includes(n.type))
      ignore.push([n.position.start.offset, n.position.end.offset]);
    else n.children?.forEach(walk);
  }
  walk(fromMarkdown(text));
  const re =
    /\{\{([\w-]+):([^{}\n]+)\}\}|\[@([\p{L}\p{N}_.-]+)(?:,\s*([^\]\n]+))?\]|\b(?:TODO|TBD|FIXME|XXX|NaN)\b|\?\?\?|[+\-−]?(?:\d+(?:[.,]\d+)?|[.,]\d+)(?:[eE][+\-−]?\d+)?%?/gu;
  return Array.from(text.matchAll(re))
    .filter((m) => !ignore.some(([a, b]) => m.index >= a && m.index < b))
    .map((m) => ({
      at: m.index,
      raw: m[0],
      type:
        m[1] || (m[3] ? "cite" : /\d/.test(m[0]) ? "number" : "placeholder"),
      key: m[2] || m[3] || m[0],
      locator: m[4]?.trim() || "",
    }));
}
